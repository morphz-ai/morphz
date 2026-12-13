// The panel belongs to the local Mac, never to the captured window. Keep it
// immediately above that window in the normal stack, below any occluding app.
// AppKit, observer lifetimes and pointer updates all run on the main queue.
@interface MZControlMark : NSView
@property(nonatomic) BOOL remote;
@property(nonatomic) BOOL pointing;
@property(nonatomic) NSPoint tip;
@end

@implementation MZControlMark
- (BOOL)isFlipped { return YES; }
- (BOOL)isAccessibilityElement { return NO; }
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (void)drawRect:(NSRect)dirty {
    NSRectFillUsingOperation(dirty,NSCompositingOperationClear);
    NSColor *ink=[NSColor colorWithSRGBRed:.045 green:.10 blue:.13 alpha:1];
    NSColor *accent=self.remote ? [NSColor colorWithSRGBRed:.52 green:.67 blue:1 alpha:1]
                                : [NSColor colorWithSRGBRed:.32 green:.89 blue:.88 alpha:1];
    NSBezierPath *rim=[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds,1.75,1.75)
                                                    xRadius:10 yRadius:10];
    [[ink colorWithAlphaComponent:.32] setStroke];
    rim.lineWidth=3.5;
    [rim stroke];
    [[accent colorWithAlphaComponent:.95] setStroke];
    rim.lineWidth=2;
    [rim stroke];
    if (!self.pointing) return;
    [NSGraphicsContext saveGraphicsState];
    NSAffineTransform *position=[NSAffineTransform transform];
    [position translateXBy:self.tip.x yBy:self.tip.y];
    // Keep the hotspot exact even near the window's bottom or right edge.
    [position scaleXBy:self.tip.x>NSMaxX(self.bounds)-24?-1:1
                   yBy:self.tip.y>NSMaxY(self.bounds)-24?-1:1];
    [position concat];
    NSBezierPath *arrow=[NSBezierPath bezierPath];
    [arrow moveToPoint:NSZeroPoint];
    [arrow lineToPoint:NSMakePoint(19,7.5)];
    [arrow lineToPoint:NSMakePoint(10.5,10.5)];
    [arrow lineToPoint:NSMakePoint(7.5,19)];
    [arrow closePath];
    arrow.lineJoinStyle=NSLineJoinStyleRound;
    arrow.lineWidth=1.65;
    NSShadow *shadow=[NSShadow new];
    shadow.shadowBlurRadius=3;
    shadow.shadowColor=[ink colorWithAlphaComponent:.44];
    shadow.shadowOffset=NSMakeSize(0,-1);
    [shadow set];
    [accent setFill];
    [arrow fill];
    [ink setStroke];
    [arrow stroke];
    [NSGraphicsContext restoreGraphicsState];
}
@end

@interface MZWindowIndicator : NSPanel
@property(copy) NSString *key;
@property(copy) NSString *revision;
@property(strong) MZControlMark *mark;
@property(strong) id observer;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) BOOL placementPending;
- (void)place;
- (void)placeAfterLayout;
@end

static void MZFrameChanged(AXObserverRef observer, AXUIElementRef target, CFStringRef name, void *info) {
    MZWindowIndicator *panel=(__bridge MZWindowIndicator *)info;
    if (CFEqual(name,kAXUIElementDestroyedNotification)) {
        [panel orderOut:nil];
        CFRunLoopRemoveSource(CFRunLoopGetMain(),AXObserverGetRunLoopSource(observer),kCFRunLoopCommonModes);
        panel.observer=nil;
    } else if (CFEqual(name,kAXWindowMiniaturizedNotification)) {
        panel.mark.pointing=NO;
        [panel orderOut:nil];
    } else [panel placeAfterLayout];
}

@implementation MZWindowIndicator
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
- (instancetype)initWithKey:(NSString *)key {
    if ((self=[super initWithContentRect:NSMakeRect(0,0,1,1)
             styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel
             backing:NSBackingStoreBuffered defer:NO])) {
        _key=[key copy];
        self.opaque=NO;
        self.hasShadow=NO;
        self.backgroundColor=NSColor.clearColor;
        self.ignoresMouseEvents=YES;
        self.hidesOnDeactivate=NO;
        self.releasedWhenClosed=NO;
        self.animationBehavior=NSWindowAnimationBehaviorNone;
        self.level=NSNormalWindowLevel;
        self.collectionBehavior=NSWindowCollectionBehaviorTransient|NSWindowCollectionBehaviorIgnoresCycle
            |NSWindowCollectionBehaviorFullScreenAuxiliary;
        [self setAccessibilityElement:NO];
        _mark=[[MZControlMark alloc] initWithFrame:self.contentView.bounds];
        self.contentView=_mark;
        NSNotificationCenter *workspace=NSWorkspace.sharedWorkspace.notificationCenter;
        for (NSString *name in @[NSWorkspaceDidActivateApplicationNotification,
            NSWorkspaceDidHideApplicationNotification,NSWorkspaceDidUnhideApplicationNotification,
            NSWorkspaceDidTerminateApplicationNotification,NSWorkspaceActiveSpaceDidChangeNotification,
            NSWorkspaceSessionDidResignActiveNotification,NSWorkspaceSessionDidBecomeActiveNotification])
            [workspace addObserver:self selector:@selector(reposition:) name:name object:nil];
        [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(reposition:)
            name:NSApplicationDidChangeScreenParametersNotification object:nil];
    }
    return self;
}
// AX can announce a resize before WindowServer has committed the frame.
// Coalesce the notifications for that layout, not a periodic desktop scan.
- (void)placeAfterLayout {
    if (_placementPending) return;
    _placementPending=YES;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,80*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
        self.placementPending=NO;
        if (self.observer) [self place];
    });
}
- (void)reposition:(NSNotification *)event { [self place]; }
- (void)watch:(id)root pid:(pid_t)pid {
    if (_observer || !root) return;
    AXObserverRef observer=NULL;
    if (AXObserverCreate(pid,MZFrameChanged,&observer)!=kAXErrorSuccess) return;
    _observer=CFBridgingRelease(observer);
    for (NSString *name in @[(__bridge id)kAXMovedNotification,(__bridge id)kAXResizedNotification,
        (__bridge id)kAXWindowMovedNotification,(__bridge id)kAXWindowResizedNotification,
        (__bridge id)kAXUIElementDestroyedNotification,(__bridge id)kAXWindowMiniaturizedNotification,
        (__bridge id)kAXWindowDeminiaturizedNotification])
        AXObserverAddNotification(observer,(__bridge AXUIElementRef)root,(__bridge CFStringRef)name,
            (__bridge void *)self);
    AXUIElementRef app=AXUIElementCreateApplication(pid);
    AXUIElementSetMessagingTimeout(app,.20);
    AXObserverAddNotification(observer,app,kAXMainWindowChangedNotification,(__bridge void *)self);
    CFRelease(app);
    CFRunLoopAddSource(CFRunLoopGetMain(),AXObserverGetRunLoopSource(observer),kCFRunLoopCommonModes);
}
- (void)detach {
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
    [NSNotificationCenter.defaultCenter removeObserver:self];
    if (_observer) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(),AXObserverGetRunLoopSource((__bridge AXObserverRef)_observer),
                              kCFRunLoopCommonModes);
        _observer=nil;
    }
    [self orderOut:nil];
}
- (void)place {
    NSDictionary *window=unlocked()?lookup(self.key):nil;
    NSArray *b=window[@"bounds"];
    NSScreen *primary=NSScreen.screens.firstObject;
    if (!primary || !b || [b[2] doubleValue]<8 || [b[3] doubleValue]<8) {
        self.mark.pointing=NO;
        [self orderOut:nil];
        return;
    }
    NSRect frame=NSMakeRect([b[0] doubleValue],NSMaxY(primary.frame)-[b[1] doubleValue]-[b[3] doubleValue],
                            [b[2] doubleValue],[b[3] doubleValue]);
    if (!NSEqualRects(self.frame,frame)) {
        self.mark.pointing=NO;
        [self setFrame:frame display:NO];
    }
    [self orderWindow:NSWindowAbove relativeTo:[window[@"number"] integerValue]];
    self.mark.needsDisplay=YES;
}
- (void)invalidateTip {
    NSPoint tip=self.mark.tip;
    [self.mark setNeedsDisplayInRect:NSMakeRect(tip.x-28,tip.y-28,56,56)];
}
- (void)point:(NSPoint)tip {
    if (!self.visible || !NSPointInRect(tip,self.mark.bounds)) return;
    if (self.mark.pointing) [self invalidateTip];
    self.mark.tip=tip;
    self.mark.pointing=YES;
    [self invalidateTip];
    NSUInteger current=++_generation;
    __weak MZWindowIndicator *weak=self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,1800*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
        MZWindowIndicator *panel=weak;
        if (panel.generation==current) {
            panel.mark.pointing=NO;
            [panel invalidateTip];
        }
    });
}
@end

static NSMutableDictionary<NSString *,MZWindowIndicator *> *MZIndicators(void) {
    static NSMutableDictionary *indicators;
    if (!indicators) indicators=[NSMutableDictionary new];
    return indicators;
}

void morphz_update_indicators(NSArray *entries) {
    NSMutableDictionary *map=MZIndicators();
    NSMutableSet *retired=[NSMutableSet setWithArray:map.allKeys];
    for (NSDictionary *entry in entries) {
        BOOL human=[entry[@"mode"] isEqual:@"human"];
        if (!human && ![entry[@"mode"] isEqual:@"agent"]) continue;
        NSString *key=entry[@"window"];
        MZWindowIndicator *panel=map[key];
        if (!panel) map[key]=panel=[[MZWindowIndicator alloc] initWithKey:key];
        [retired removeObject:key];
        if (![panel.revision isEqual:entry[@"revision"]]) panel.mark.pointing=NO;
        panel.revision=entry[@"revision"];
        panel.mark.remote=human;
        [panel place];
    }
    for (NSString *key in retired) {
        [map[key] detach];
        [map removeObjectForKey:key];
    }
}

// The same approved AX window that was resolved on the capture worker. Do
// not enumerate applications or ask for new permission to draw a decoration.
static void MZWatchWindow(NSDictionary *win, NSString *revision, id root) {
    if (!root) return;
    dispatch_async(dispatch_get_main_queue(),^{
        MZWindowIndicator *panel=MZIndicators()[win[@"window"]];
        if ([panel.revision isEqual:revision]) [panel watch:root pid:[win[@"pid"] intValue]];
    });
}

// Coordinates come from the dispatched event (including each drag step) or
// a successfully invoked AX control. Never move or hide the system cursor.
static void MZShowPoint(NSDictionary *win, NSString *revision, CGPoint screen) {
    NSArray *b=win[@"bounds"];
    NSPoint tip=NSMakePoint(screen.x-[b[0] doubleValue],screen.y-[b[1] doubleValue]);
    dispatch_async(dispatch_get_main_queue(),^{
        MZWindowIndicator *panel=MZIndicators()[win[@"window"]];
        if ([panel.revision isEqual:revision] && !panel.mark.remote &&
            [lookup(panel.key)[@"bounds"] isEqual:b]) [panel point:tip];
    });
}

static void MZShowElement(NSDictionary *request, NSDictionary *win) {
    NSArray *b=request[@"expected_element"][@"bounds"];
    if (![b isKindOfClass:NSArray.class] || b.count!=4 || [request[@"action"] isEqual:@"read_text"]) return;
    MZShowPoint(win,request[@"local_revision"],CGPointMake([b[0] doubleValue]+[b[2] doubleValue]/2,
                                                          [b[1] doubleValue]+[b[3] doubleValue]/2));
}
