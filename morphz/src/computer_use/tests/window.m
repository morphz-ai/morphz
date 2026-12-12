// Exercise the receiver, not just the CGEvent builder. The child knows the
// window number but does not own the window. All events travel over a pipe
// and enter this test's own AppKit queue. Nothing is injected into the Mac.
#import "../macos.m"
#import <assert.h>

static int sendWindowEvents(NSInteger number,CGFloat x,CGFloat y) {
    NSDictionary *win=@{@"number":@(number),@"bounds":@[@(x),@(y),@498,@264]};
    NSArray *ops=@[
        @{@"action":@"double_click",@"x":@(211./498),@"y":@(90./264)},
        @{@"action":@"drag",@"x":@(145./498),@"y":@(122./264),@"end_x":@(223./498),@"end_y":@(122./264)},
        @{@"action":@"right_click",@"x":@(184./498),@"y":@(122./264)},
        @{@"action":@"scroll",@"x":@(184./498),@"y":@(122./264),@"delta":@30}];
    NSMutableArray *events=[NSMutableArray array];
    for (NSDictionary *op in ops) {
        NSString *err=sendPointer(op,win[@"bounds"],^BOOL(CGPoint p){return YES;},^(CGEventRef raw) {
            CGEventRef event=pointerForWindow(raw,win);
            assert(event);
            CGPoint global=CGEventGetLocation(raw), offset=CGEventGetLocation(event);
            assert(fabs(offset.x-(global.x-x))<0.01 && fabs(offset.y-(global.y-y))<0.01);
            [events addObject:CFBridgingRelease(CGEventCreateData(NULL,event))];
            CFRelease(event);
        },^(NSTimeInterval time){});
        assert(!err);
    }
    NSData *data=[NSPropertyListSerialization dataWithPropertyList:events
        format:NSPropertyListBinaryFormat_v1_0 options:0 error:nil];
    [NSFileHandle.fileHandleWithStandardOutput writeData:data];
    return 0;
}

@interface TestDocument:NSTextView
@property BOOL doubleClicked;
@property BOOL dragged;
@property BOOL rightClicked;
@property BOOL scrolled;
@end
@implementation TestDocument
// The document should receive input without activating the test process.
-(BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
-(void)mouseDown:(NSEvent *)event {
    [super mouseDown:event];
    NSString *selected=[self.string substringWithRange:self.selectedRange];
    if (event.clickCount==2) self.doubleClicked=[selected isEqual:@"ORCHARD"];
    if (event.clickCount==1 && [selected isEqual:@"OCEAN"]) self.dragged=YES;
}
-(void)rightMouseDown:(NSEvent *)event {
    self.rightClicked=fabs(event.locationInWindow.x-184)<1;
}
-(void)scrollWheel:(NSEvent *)event {
    self.scrolled=event.scrollingDeltaY==30;
}
@end

int main(int argc,const char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        if (argc==4) {
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
                @autoreleasepool { exit(sendWindowEvents(atoi(argv[1]),atof(argv[2]),atof(argv[3]))); }
            });
            [NSApp run];return 1;
        }
        [NSApp finishLaunching];
        NSWindow *win=[[NSWindow alloc] initWithContentRect:NSMakeRect(-5000,600,498,264)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        assert(win.windowNumber>0);
        TestDocument *text=[[TestDocument alloc] initWithFrame:win.contentView.bounds];
        text.string=@"MAGNOLIA   ORCHARD   SKY\nRIVER    OCEAN    CLOUD";
        text.font=[NSFont fontWithName:@"Courier" size:26];
        text.textContainerInset=NSMakeSize(0,78);
        [win.contentView addSubview:text];
        win.alphaValue=0;
        [win orderBack:nil];
        [win makeFirstResponder:text];
        NSTask *task=[NSTask new];
        task.executableURL=[NSURL fileURLWithPath:@(argv[0])];
        CGRect r=win.frame;
        CGFloat top=CGRectGetHeight(CGDisplayBounds(CGMainDisplayID()))-CGRectGetMaxY(r);
        task.arguments=@[@(win.windowNumber).stringValue,@(r.origin.x).stringValue,@(top).stringValue];
        NSPipe *pipe=[NSPipe pipe];
        task.standardOutput=pipe;
        assert([task launchAndReturnError:nil]);
        NSData *data=[pipe.fileHandleForReading readDataToEndOfFile];
        [task waitUntilExit];
        assert(!task.terminationStatus);
        NSArray *batch=[NSPropertyListSerialization propertyListWithData:data options:0 format:nil error:nil];
        assert(batch.count==21);
        for (NSData *packet in batch) {
            CGEventRef raw=CGEventCreateFromData(NULL,(__bridge CFDataRef)packet);
            // CGEventPostToPid delivers a top-left window offset. In this
            // pipe fixture eventWithCGEvent: expects a screen point for an
            // NSWindow owned by the receiving process. Apply its origin once.
            CGPoint local=CGEventGetLocation(raw);
            assert(CGRectContainsPoint(win.contentView.bounds,local));
            CGEventSetLocation(raw,CGPointMake(r.origin.x+local.x,top+local.y));
            NSEvent *event=[NSEvent eventWithCGEvent:raw];
            assert(event.window==win && event.timestamp>0);
            assert(CGRectContainsPoint(win.contentView.bounds,event.locationInWindow));
            [NSApp postEvent:event atStart:NO];
            CFRelease(raw);
        }
        NSDate *deadline=[NSDate dateWithTimeIntervalSinceNow:2];
        while (!text.scrolled && deadline.timeIntervalSinceNow>0) {
            NSEvent *event=[NSApp nextEventMatchingMask:NSEventMaskAny untilDate:deadline
                inMode:NSDefaultRunLoopMode dequeue:YES];
            if (event) [NSApp sendEvent:event];
        }
        assert(text.doubleClicked && text.dragged && text.rightClicked && text.scrolled);
        puts("macOS: receiver selected ORCHARD and OCEAN, handled right click and scroll");
    }
}
