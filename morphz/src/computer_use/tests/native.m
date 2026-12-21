// Exercise the actual event builder with a recording sink. Never post into the
// desktop, touch the user's clipboard, or request privacy permissions.
#import "../macos.m"
#import <assert.h>

static NSMutableArray *record(NSDictionary *op, MZCheck check, BOOL success) {
    NSMutableArray *events=[NSMutableArray array];
    MZPost post=^(CGEventRef event) {
        [events addObject:CFBridgingRelease(CGEventCreateCopy(event))];
    };
    NSString *error=op[@"x"] ? sendPointer(op,@[@(-200),@30,@800,@400],check,post,^(NSTimeInterval time){})
                             : sendKeys(op,post);
    assert((error==nil)==success);
    return events;
}

static CGEventRef at(NSArray *events,NSUInteger index) {
    return (__bridge CGEventRef)events[index];
}

// Delayed ScreenCaptureKit completions without touching a real window.
@interface FakeCapture:NSObject
@property(copy) void (^started)(NSError *);
@property(copy) void (^stopped)(NSError *);
@property NSUInteger stops;
@property NSUInteger removed;
@end
@implementation FakeCapture
-(void)startCaptureWithCompletionHandler:(void (^)(NSError *))handler { self.started=handler; }
-(BOOL)removeStreamOutput:(id)output type:(SCStreamOutputType)type error:(NSError **)error {
    self.removed++;
    return YES;
}
-(void)stopCaptureWithCompletionHandler:(void (^)(NSError *))handler {
    assert(handler && !self.stops);
    self.stops++;
    self.stopped=handler;
}
@end

static FakeCapture *attachFeed(NSString *window,NSString *key) {
    MZWindowFeed *feed=[MZWindowFeed new];
    feed.window=@{@"window":window};
    windowFeeds()[key]=feed;
    FakeCapture *stream=[FakeCapture new];
    [feed beginCapture:(SCStream *)stream];
    return stream;
}
static int idleExitCalls = 0;
static void onIdleExit(void) { idleExitCalls++; }

static void stopTests(void) {
    idleExitCalls=0;
    morphz_set_idle_exit_callback(onIdleExit);
    FakeCapture *first=attachFeed(@"first",@"first/480");
    FakeCapture *starting=attachFeed(@"first",@"first/1280");
    FakeCapture *other=attachFeed(@"other",@"other/480");
    first.started(nil);first.started=nil;
    other.started(nil);other.started=nil;
    run(@{@"action":@"control_status",@"controller":@"stopped",@"window":@"first"});
    assert(first.stops==1 && starting.stops==0 && other.stops==0);
    assert(windowFeeds().count==1);
    starting.started(nil);starting.started=nil;
    assert(starting.stops==1);
    first.stopped(nil);
    starting.stopped(nil);
    FakeCapture *failed=attachFeed(@"error",@"error/480");
    failed.started([NSError errorWithDomain:@"fixture" code:1 userInfo:nil]);failed.started=nil;
    assert(failed.stops==0);
    morphz_stop_window_feeds(nil);
    morphz_stop_window_feeds(nil);
    assert(!windowFeeds().count && other.stops==1);
    assert(first.removed==1 && starting.removed==1 && other.removed==1);
    assert([liveWindow(@{@"window":@"late"},@{})[@"error"] isEqual:@"window_stream_closed"]);
    assert(dispatch_group_wait(captureLifetimes(), DISPATCH_TIME_NOW)!=0);
    other.stopped(nil);
    assert(dispatch_group_wait(captureLifetimes(), DISPATCH_TIME_NOW)==0);
    NSString *userStopRev=[MZLedger() check:@{@"window":@"user-stop",@"app":@"Fixture",@"title":@"Demo",@"number":@1}
                                       mode:@"agent" epoch:nil counters:nil expected:nil];
    assert(userStopRev);
    BOOL foundUserStop=NO;
    for (NSDictionary *entry in morphz_control_summary()) {
        if ([entry[@"window"] isEqual:@"user-stop"]) foundUserStop=YES;
    }
    assert(foundUserStop);
    FakeCapture *stoppedByUser=attachFeed(@"user-stop",@"user-stop/480");
    MZWindowFeed *userStoppedFeed=windowFeeds()[@"user-stop/480"];
    stoppedByUser.started(nil);stoppedByUser.started=nil;
    [userStoppedFeed stream:(SCStream *)stoppedByUser
        didStopWithError:[NSError errorWithDomain:SCStreamErrorDomain
                                             code:SCStreamErrorUserStopped
                                         userInfo:nil]];
    assert(!windowFeeds()[@"user-stop/480"] && stoppedByUser.stops==1 && stoppedByUser.removed==1);
    foundUserStop=NO;
    for (NSDictionary *entry in morphz_control_summary()) {
        if ([entry[@"window"] isEqual:@"user-stop"]) foundUserStop=YES;
    }
    assert(!foundUserStop);
    assert(idleExitCalls==1);
    stoppedByUser.stopped(nil);
    assert(dispatch_group_wait(captureLifetimes(), DISPATCH_TIME_NOW)==0);
    NSString *expiringRev=[MZLedger() check:@{@"window":@"expiring",@"app":@"Fixture",@"title":@"Demo",@"number":@2}
                                       mode:@"agent" epoch:nil counters:nil expected:nil];
    assert(expiringRev);
    FakeCapture *expiringFeed=attachFeed(@"expiring",@"expiring/480");
    expiringFeed.started(nil);expiringFeed.started=nil;
    [MZLedger() expire:NSProcessInfo.processInfo.systemUptime+601];
    assert(expiringFeed.stops==1 && !windowFeeds().count && !morphz_control_summary().count);
    assert(idleExitCalls==2);
    assert(dispatch_group_wait(captureLifetimes(), DISPATCH_TIME_NOW)!=0);
    expiringFeed.stopped(nil);
    assert(dispatch_group_wait(captureLifetimes(), DISPATCH_TIME_NOW)==0);
    morphz_set_idle_exit_callback(NULL);
    puts("macOS: release, late start, startup failure, user stop, expiry idle-exit and capture shutdown passed");
}

int main(void) {
    @autoreleasepool {
        // Exercise the actual helper-to-Runtime JSON wire type, including
        // disabled entries and the original indices across separators.
        assert(!menuRecord(1,@"",@YES,nil));
        NSArray *menu=@[menuRecord(0,@"One",@YES,nil),menuRecord(2,@"Two",@NO,nil)];
        NSData *encoded=[NSJSONSerialization dataWithJSONObject:menu options:0 error:nil];
        NSArray *decoded=[NSJSONSerialization JSONObjectWithData:encoded options:0 error:nil];
        assert(decoded.count==2 && [decoded[1][@"index"] intValue]==2);
        assert(decoded[0][@"enabled"]==(__bridge id)kCFBooleanTrue);
        assert(decoded[1][@"enabled"]==(__bridge id)kCFBooleanFalse);
        MZCheck all=^BOOL(CGPoint p){return YES;};
        NSArray *events=record(@{@"action":@"double_click",@"x":@0.5,@"y":@0.25},all,YES);
        assert(events.count==4);
        for (int i=0;i<4;i++) {
            CGEventRef e=at(events,i);
            assert(CGEventGetType(e)==(i%2?kCGEventLeftMouseUp:kCGEventLeftMouseDown));
            assert(CGEventGetIntegerValueField(e,kCGMouseEventClickState)==i/2+1);
            assert(CGPointEqualToPoint(CGEventGetLocation(e),CGPointMake(200,130)));
        }
        events=record(@{@"action":@"right_click",@"x":@0.5,@"y":@0.5},all,YES);
        assert(events.count==2 && CGEventGetType(at(events,0))==kCGEventRightMouseDown
            && CGEventGetType(at(events,1))==kCGEventRightMouseUp);
        events=record(@{@"action":@"hover",@"x":@0,@"y":@0.5},all,YES);
        assert(events.count==1 && CGEventGetType(at(events,0))==kCGEventMouseMoved);
        CGEventRef boundHover=pointerForWindow(at(events,0),@{@"number":@42,@"bounds":@[@(-200),@30,@800,@400]});
        assert(boundHover && CGEventGetType(boundHover)==kCGEventMouseMoved);
        assert([NSEvent eventWithCGEvent:boundHover].pressure==0.0f);
        CFRelease(boundHover);
        events=record(@{@"action":@"long_press",@"x":@0,@"y":@0},all,YES);
        assert(events.count==2 && CGEventGetType(at(events,1))==kCGEventLeftMouseUp);
        events=record(@{@"action":@"horizontal_scroll",@"delta":@(-30),@"x":@0,@"y":@0.5},all,YES);
        assert(events.count==1 && CGEventGetType(at(events,0))==kCGEventScrollWheel);
        assert(CGEventGetIntegerValueField(at(events,0),kCGScrollWheelEventPointDeltaAxis2)==-30);
        NSDictionary *drag=@{@"action":@"drag",@"x":@0.25,@"y":@0.25,@"end_x":@0.75,@"end_y":@0.75};
        events=record(drag,all,YES);
        assert(events.count==14);
        assert(CGEventGetType(at(events,0))==kCGEventLeftMouseDown);
        for (int i=1;i<=12;i++) assert(CGEventGetType(at(events,i))==kCGEventLeftMouseDragged);
        assert(CGPointEqualToPoint(CGEventGetLocation(at(events,13)),CGPointMake(400,330)));
        events=record(drag,^BOOL(CGPoint p){return p.x<165 || p.x>390;},NO);
        assert(events.count>2 && events.count<14);
        assert(CGEventGetType(at(events,events.count-1))==kCGEventLeftMouseUp);
        assert(CGEventGetLocation(at(events,events.count-1)).x<165);
        assert(record(drag,^BOOL(CGPoint p){return p.x<350;},NO).count==0);
        events=record(@{@"action":@"shortcut",@"modifiers":@[@"command",@"shift"],@"key":@"z"},all,YES);
        assert(events.count==2);
        for (int i=0;i<2;i++){
            assert(CGEventGetFlags(at(events,i))==(kCGEventFlagMaskCommand|kCGEventFlagMaskShift));
            assert(CGEventGetIntegerValueField(at(events,i),kCGKeyboardEventKeycode)==6);
        }
        for (NSString *key in @[@"cut",@"copy",@"paste",@"save",@"undo",@"select_all"]) {
            events=record(@{@"action":@"key",@"key":key},all,YES);
            assert(events.count==2 && CGEventGetFlags(at(events,0))==kCGEventFlagMaskCommand);
        }
        events=record(@{@"action":@"shortcut",@"modifiers":@[@"primary",@"alt"],@"key":@"z"},all,YES);
        assert(events.count==2 && CGEventGetFlags(at(events,0))==(kCGEventFlagMaskCommand|kCGEventFlagMaskAlternate));
        events=record(@{@"action":@"shortcut",@"modifiers":@[@"meta"],@"key":@"z"},all,YES);
        assert(events.count==2 && CGEventGetFlags(at(events,0))==kCGEventFlagMaskCommand);
        events=record(@{@"action":@"shortcut",@"modifiers":@[@"bad"],@"key":@"z"},all,NO);
        assert(!events.count);
        events=record(@{@"action":@"type",@"text":@"中文ABC"},all,YES);
        assert(events.count==2);
        events=record(@{@"action":@"type",@"text":@"0123456789abcde🦋xyz\n第二行测试文本超过二十个字符的完整输入"},all,YES);
        assert(events.count>=8);
        BOOL sawReturn=NO;
        for (NSUInteger i=0;i<events.count;i++) {
            CGEventRef e=at(events,i);
            if (CGEventGetIntegerValueField(e,kCGKeyboardEventKeycode)==36) {
                sawReturn=YES;
            } else {
                UniChar buf[32];
                UniCharCount len=0;
                CGEventKeyboardGetUnicodeString(e,32,&len,buf);
                assert(len<=16);
                if (len>0) assert(!CFStringIsSurrogateHighCharacter(buf[len-1]));
            }
        }
        assert(sawReturn);
        NSPasteboard *board=[NSPasteboard pasteboardWithUniqueName];
        NSString *s=[[@"文" stringByPaddingToLength:2047 withString:@"文" startingAtIndex:0] stringByAppendingString:@"🦋文"];
        NSDictionary *write=clipboard(@{@"action":@"clipboard_write",@"text":s},board);
        assert([write[@"delivered"] boolValue]);
        NSDictionary *first=clipboard(@{@"action":@"clipboard_read"},board);
        assert([first[@"next"] unsignedIntegerValue]==2047);
        NSDictionary *next=@{@"action":@"clipboard_read",@"offset":first[@"next"],@"revision":first[@"revision"]};
        NSDictionary *second=clipboard(next,board);
        assert([second[@"text"] isEqual:@"🦋文"] && ![second[@"has_more"] boolValue]);
        [board clearContents];
        assert([clipboard(next,board)[@"error"] isEqual:@"clipboard_changed"]);
        [board releaseGlobally];
        stopTests();
        puts("macOS: pointer event sequences, occlusion, shortcuts and private pasteboard pages passed");
    }
}
