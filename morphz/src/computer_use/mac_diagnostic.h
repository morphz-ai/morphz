// Minimal end-to-end diagnostic. No screen picker, no file or window
// argument. The only capturable object is this process's own test window.
// Print counts and timings, never pixels. Do not prompt if the Mac is locked.
static void finishCheckWindowFeed(int code) {
    morphz_drain_window_feeds();
    exit(code);
}

static int checkWindowFeed(void) {
    if (!unlocked() || !CGPreflightScreenCaptureAccess()) {
        puts("{\"available\":false}");
        return 2;
    }
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    [NSApp finishLaunching];
    NSWindow *test=[[NSWindow alloc] initWithContentRect:NSMakeRect(40,40,320,180)
        styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    test.backgroundColor=NSColor.systemTealColor;
    test.title=@"Morphz Computer Use · 取景自检";
    [test orderBack:nil];
    CGWindowID number=(CGWindowID)test.windowNumber;
    [test display];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,200*NSEC_PER_MSEC),dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
        @autoreleasepool {
            NSArray *rows=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,number));
            NSDictionary *source=describe(rows.firstObject);
            if (!source || [source[@"pid"] intValue]!=getpid() || [source[@"number"] unsignedIntValue]!=number) { puts("{\"error\":\"window_missing\"}");finishCheckWindowFeed(3); }
            NSMutableDictionary *req=[@{@"action":@"preview",@"window":source[@"window"],@"view_epoch":@"check",
                                        @"operator":@NO,@"max_side":@1280} mutableCopy];
            NSTimeInterval start=NSProcessInfo.processInfo.systemUptime;
            NSDictionary *first=liveWindow(source,req);
            if (!first[@"jpeg"] || !first[@"preview_id"]) { puts("{\"first_frame\":false}");finishCheckWindowFeed(4); }
            NSTimeInterval ready=NSProcessInfo.processInfo.systemUptime;
            req[@"previous"]=first[@"preview_id"];
            int reused=0;
            for (int i=0;i<10;i++) {
                [NSThread sleepForTimeInterval:0.035];
                NSDictionary *view=liveWindow(source,req);
                if (view[@"error"] || !view[@"preview_id"]) { puts("{\"error\":\"feed_lost\"}");finishCheckWindowFeed(5); }
                if ([view[@"unchanged"] boolValue] && !view[@"jpeg"]) reused++;
                req[@"previous"]=view[@"preview_id"];
            }
            dispatch_sync(dispatch_get_main_queue(),^{
                test.backgroundColor=NSColor.systemOrangeColor;
                [test display];
            });
            NSTimeInterval changed=NSProcessInfo.processInfo.systemUptime;
            BOOL updated=NO;
            for (int i=0;i<40 && !updated;i++) {
                [NSThread sleepForTimeInterval:0.025];
                NSDictionary *view=liveWindow(source,req);
                updated=view[@"jpeg"] && ![view[@"jpeg"] isEqual:first[@"jpeg"]] &&
                    ![view[@"preview_id"] isEqual:req[@"previous"]];
            }
            NSTimeInterval arrived=NSProcessInfo.processInfo.systemUptime;
            req[@"view_epoch"]=@"other";
            NSDictionary *another=liveWindow(source,req);
            BOOL fresh=another[@"jpeg"] && ![another[@"preview_id"] isEqual:req[@"previous"]];
            if (!another[@"preview_id"]) { puts("{\"error\":\"epoch_change_failed\"}");finishCheckWindowFeed(6); }
            req[@"previous"]=another[@"preview_id"];
            [NSThread sleepForTimeInterval:2.6];
            BOOL expired=liveWindow(source,req)[@"jpeg"]!=nil;
            printf("{\"first_ms\":%.0f,\"update_ms\":%.0f,\"reused\":%d,\"changed\":%d,\"fresh\":%d,\"expired\":%d}\n",
                (ready-start)*1000,(arrived-changed)*1000,reused,updated,fresh,expired);
            finishCheckWindowFeed(reused>0 && updated && fresh && expired ? 0 : 7);
        }
    });
    [NSApp run];
    return 1;
}
