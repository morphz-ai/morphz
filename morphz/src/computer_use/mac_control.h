// The local owner can suspend a single window, including background AX edits.
// A local transition invalidates observations even if the window never moved.
// Only counters for hardware activity are sampled. No event tap, characters,
// mouse positions, application log or additional system permission.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

static NSDictionary *MZHardwareCounters(void) {
    return @{
        @"keys":@(CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState,kCGEventKeyDown)),
        @"left":@(CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState,kCGEventLeftMouseDown)),
        @"right":@(CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState,kCGEventRightMouseDown)),
        @"scroll":@(CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState,kCGEventScrollWheel))
    };
}

static void morphz_on_windows_expired(NSArray<NSString *> *windows, BOOL ledgerEmpty);

@interface MZControlLedger : NSObject
@property(nonatomic,strong) NSMutableDictionary<NSString *,NSMutableDictionary *> *windows;
@end
@implementation MZControlLedger
- (instancetype)init {
    if ((self=[super init])) _windows=[NSMutableDictionary new];
    return self;
}
- (void)changed {
    dispatch_async(dispatch_get_main_queue(),^{
        [NSNotificationCenter.defaultCenter postNotificationName:@"MorphzControlChanged" object:nil];
    });
}
- (void)expire:(NSTimeInterval)now {
    NSMutableArray<NSString *> *expired=[NSMutableArray new];
    for (NSString *key in _windows.allKeys) {
        NSMutableDictionary *item=_windows[key];
        if (now-[item[@"time"] doubleValue] >= 600) {
            [_windows removeObjectForKey:key];
            [expired addObject:key];
            [self changed];
        } else if ([item[@"mode"] isEqual:@"human"] && now-[item[@"time"] doubleValue]>=12) {
            item[@"mode"]=@"paused";
            item[@"revision"]=NSUUID.UUID.UUIDString;
            [self changed];
        }
    }
    if (expired.count) morphz_on_windows_expired(expired, _windows.count==0);
}
- (void)schedule:(NSString *)key after:(NSTimeInterval)seconds {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)((seconds+0.05)*NSEC_PER_SEC)),dispatch_get_main_queue(),^{
        @synchronized(self) {
            NSTimeInterval now=NSProcessInfo.processInfo.systemUptime;
            [self expire:now];
            NSMutableDictionary *item=self.windows[key];
            if (item && [item[@"timer"] doubleValue] <= now) {
                NSTimeInterval next=[item[@"time"] doubleValue]+([item[@"mode"] isEqual:@"human"]?12:600);
                item[@"timer"]=@(next);
                [self schedule:key after:MAX(0,next-now)];
            }
        }
    });
}
- (void)change:(NSMutableDictionary *)item local:(BOOL)local {
    item[@"local"]=@(local);
    item[@"revision"]=NSUUID.UUID.UUIDString;
    if (local && item[@"operator"]) item[@"retired"]=item[@"operator"];
    [self changed];
}
- (BOOL)toggle:(NSString *)key revision:(NSString *)revision {
    @synchronized(self) {
        NSMutableDictionary *item=_windows[key];
        if (![item[@"revision"] isEqual:revision]) return NO;
        [self change:item local:![item[@"local"] boolValue]];
        [item removeObjectForKey:@"counters"];
        return YES;
    }
}
- (BOOL)mode:(NSString *)mode window:(NSString *)key {
    @synchronized(self) {
        [self expire:NSProcessInfo.processInfo.systemUptime];
        NSMutableDictionary *item=_windows[key];
        if (!item) return NO;
        if ([item[@"local"] boolValue] && ([mode isEqual:@"human"] || [mode isEqual:@"agent"])) return NO;
        if ([mode isEqual:@"stopped"]) {
            [_windows removeObjectForKey:key];
            [self changed];
        } else if (![mode isEqual:item[@"mode"]]) {
            item[@"mode"]=mode;
            item[@"revision"]=NSUUID.UUID.UUIDString;
            NSTimeInterval now=NSProcessInfo.processInfo.systemUptime;
            item[@"time"]=@(now);
            if ([mode isEqual:@"human"] && [item[@"timer"] doubleValue]>now+12) {
                item[@"timer"]=@(now+12);
                [self schedule:key after:12];
            }
            [self changed];
        }
        return YES;
    }
}
- (NSString *)beforeCapture:(NSString *)key epoch:(NSString *)epoch {
    @synchronized(self) {
        [self expire:NSProcessInfo.processInfo.systemUptime];
        NSDictionary *item=_windows[key];
        if ([item[@"local"] boolValue] || (epoch && [item[@"retired"] isEqual:epoch])) return nil;
        return item[@"revision"] ?: @"";
    }
}
- (NSArray *)summary {
    @synchronized(self) {
        [self expire:NSProcessInfo.processInfo.systemUptime];
        NSMutableArray *items=[NSMutableArray new];
        for (NSString *key in [_windows.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
            NSDictionary *entry=_windows[key];
            [items addObject:@{@"window":key,@"label":entry[@"label"],@"revision":entry[@"revision"],
                @"mode":[entry[@"local"] boolValue]?@"local":entry[@"mode"]}];
        }
        return items;
    }
}
// Called before a capture and again immediately before delivery. The operator
// epoch is private to the verified control transport and never exposed locally.
- (NSString *)check:(NSDictionary *)source mode:(NSString *)mode epoch:(NSString *)epoch
             counters:(NSDictionary *)counters expected:(NSString *)expected {
    @synchronized(self) {
        NSString *key=source[@"window"];
        NSTimeInterval now=NSProcessInfo.processInfo.systemUptime;
        [self expire:now];
        NSMutableDictionary *item=_windows[key];
        if (!item) {
            if (expected || _windows.count>=32) return nil;
            item=[@{@"revision":NSUUID.UUID.UUIDString,@"time":@(now),@"mode":mode} mutableCopy];
            _windows[key]=item;
        }
        if (expected && ![item[@"revision"] isEqual:expected]) return nil;
        if (counters.count && item[@"counters"] && ![item[@"counters"] isEqual:counters] && ![item[@"local"] boolValue])
            [self change:item local:YES];
        if ([item[@"local"] boolValue] || (epoch && [item[@"retired"] isEqual:epoch])) return nil;
        if (counters.count) item[@"counters"]=counters;
        else if (counters) [item removeObjectForKey:@"counters"];
        if (epoch) item[@"operator"]=epoch;
        NSString *title=source[@"title"];
        NSString *label=[NSString stringWithFormat:@"%@ · %@",source[@"app"],title.length?title:source[@"number"]];
        NSArray *bounds=source[@"bounds"] ?: @[];
        if (![item[@"label"] isEqual:label] || ![item[@"mode"] isEqual:mode] ||
                ![item[@"bounds"] isEqual:bounds]) {
            item[@"bounds"]=bounds;
            item[@"label"]=label;
            item[@"mode"]=mode;
            [self changed];
        }
        item[@"time"]=@(now);
        NSTimeInterval delay=[mode isEqual:@"human"]?12:600;
        if (!item[@"timer"] || [item[@"timer"] doubleValue]>now+delay) {
            item[@"timer"]=@(now+delay);
            [self schedule:key after:delay];
        }
        return item[@"revision"];
    }
}
@end

static MZControlLedger *MZLedger(void) {
    static MZControlLedger *ledger;
    static dispatch_once_t once;
    dispatch_once(&once,^{ledger=[MZControlLedger new];});
    return ledger;
}

NSArray *morphz_control_summary(void) { return [MZLedger() summary]; }
void morphz_control_toggle(NSString *key,NSString *revision) { [MZLedger() toggle:key revision:revision]; }
