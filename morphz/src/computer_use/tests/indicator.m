// Only synthetic windows, private event loop, no input or screen recording.
#import "../macos.m"
#import <assert.h>

static void advance(NSTimeInterval time) {
    NSDate *until=[NSDate dateWithTimeIntervalSinceNow:time];
    [NSRunLoop.mainRunLoop runUntilDate:until];
}
static NSDictionary *sourceFor(NSWindow *doc) {
    // AppKit can return from orderBack:/setFrame: one compositor transaction
    // before the WindowServer knows the new geometry.
    NSDate *deadline=[NSDate dateWithTimeIntervalSinceNow:2];
    do {
        NSArray *rows=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,
                                                                  (CGWindowID)doc.windowNumber));
        NSDictionary *win=describe(rows.firstObject);
        if (win && [win[@"pid"] intValue]==getpid()) {
            NSRect frame=doc.frame;
            frame.origin.y=NSMaxY(NSScreen.screens.firstObject.frame)-NSMaxY(frame);
            if ([win[@"bounds"] isEqual:rect(frame)]) return win;
        }
        advance(.01);
    } while (deadline.timeIntervalSinceNow>0);
    assert(!"test window did not settle");
    return nil;
}
static NSWindow *document(CGFloat x) {
    NSWindow *doc=[[NSWindow alloc] initWithContentRect:NSMakeRect(x,90,580,320)
        styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
    doc.releasedWhenClosed=NO;
    doc.animationBehavior=NSWindowAnimationBehaviorNone;
    doc.backgroundColor=NSColor.whiteColor;
    [doc orderBack:nil];
    return doc;
}
static void proof(MZControlMark *mark) {
    NSString *output=NSProcessInfo.processInfo.environment[@"MORPHZ_INDICATOR_PROOF"];
    if (!output.length) return;
    // Render this actual panel view over a sample page without reading the desktop.
    NSBitmapImageRep *surface=[mark bitmapImageRepForCachingDisplayInRect:mark.bounds];
    [mark cacheDisplayInRect:mark.bounds toBitmapImageRep:surface];
    NSImage *page=[[NSImage alloc] initWithSize:mark.bounds.size];
    [page lockFocusFlipped:YES];
    [[NSColor colorWithSRGBRed:.98 green:.975 blue:.96 alpha:1] setFill];
    NSRectFill(mark.bounds);
    [[NSColor colorWithSRGBRed:.92 green:.92 blue:.91 alpha:1] setFill];
    NSRectFill(NSMakeRect(0,0,580,34));
    int x=18;
    for (NSColor *dot in @[NSColor.systemRedColor,NSColor.systemOrangeColor,NSColor.systemGreenColor]) {
        [dot setFill];
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x,12,10,10)] fill];
        x+=18;
    }
    NSColor *ink=[NSColor colorWithSRGBRed:.13 green:.18 blue:.22 alpha:1];
    [@"沿海观测记录  —  文稿" drawAtPoint:NSMakePoint(222,9) withAttributes:
        @{NSFontAttributeName:[NSFont systemFontOfSize:12],NSForegroundColorAttributeName:ink}];
    [@"潮汐与港口" drawAtPoint:NSMakePoint(48,72) withAttributes:
        @{NSFontAttributeName:[NSFont boldSystemFontOfSize:24],NSForegroundColorAttributeName:ink}];
    [@"退潮后的石堤上，留下了一道浅色的线。\n\n从港口向北走，下午三点的风已经换了方向。\n\n上一次来这里，渔船还挤在旧码头边上。" drawAtPoint:NSMakePoint(48,128)
        withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:15],NSForegroundColorAttributeName:ink}];
    [surface drawInRect:mark.bounds fromRect:NSZeroRect operation:NSCompositingOperationSourceOver
               fraction:1 respectFlipped:YES hints:nil];
    [page unlockFocus];
    NSBitmapImageRep *bitmap=[[NSBitmapImageRep alloc] initWithData:page.TIFFRepresentation];
    assert([[bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:output atomically:YES]);
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        NSWindow *a=document(60), *b=document(100);
        NSDictionary *one=sourceFor(a), *two=sourceFor(b);
        NSString *key=one[@"window"], *other=two[@"window"];
        MZControlLedger *ledger=MZLedger();
        id token=[NSNotificationCenter.defaultCenter addObserverForName:@"MorphzControlChanged" object:nil
            queue:nil usingBlock:^(NSNotification *note){ morphz_update_indicators(ledger.summary); }];
        NSString *rev=[ledger check:one mode:@"agent" epoch:nil counters:nil expected:nil];
        assert([ledger check:two mode:@"agent" epoch:nil counters:nil expected:nil]);
        advance(.05);
        MZWindowIndicator *p=MZIndicators()[key];
        assert(MZIndicators().count==2 && p.visible && !p.mark.remote && !p.mark.pointing);
        assert(p.ignoresMouseEvents && !p.canBecomeKeyWindow && !p.canBecomeMainWindow && !p.keyWindow);
        assert(NSEqualRects(p.frame,a.frame) && NSEqualSizes(p.mark.bounds.size,a.frame.size));
        assert(![p.mark hitTest:NSMakePoint(50,50)] && !p.mark.accessibilityElement);
        NSArray *area=one[@"bounds"];
        MZShowPoint(one,rev,windowPoint(area,@.25,@.5));
        advance(.04);
        assert(p.mark.pointing && NSEqualPoints(p.mark.tip,NSMakePoint(145,160)));
        assert(![MZIndicators()[other] mark].pointing);
        NSArray *control=@[@([area[0] doubleValue]+375),@([area[1] doubleValue]+152),@40,@40];
        MZShowElement(@{@"action":@"press",@"local_revision":rev,@"expected_element":@{@"bounds":control}},one);
        advance(.04);
        assert(NSEqualPoints(p.mark.tip,NSMakePoint(395,172)));
        proof(p.mark);
        [a setFrame:NSMakeRect(68,90,564,300) display:YES];
        NSDictionary *moved=sourceFor(a);
        assert([ledger check:moved mode:@"agent" epoch:nil counters:nil expected:rev]);
        MZShowPoint(one,rev,windowPoint(area,@.75,@.5));
        advance(.04);
        assert(NSEqualRects(a.frame,p.frame) && !p.mark.pointing);
        assert([ledger mode:@"human" window:key]);
        advance(.04);
        assert(p.mark.remote && p.visible && !p.mark.pointing);
        assert([ledger mode:@"paused" window:key]);
        advance(.04);
        assert(!MZIndicators()[key] && !p.visible && MZIndicators()[other].visible);
        assert([ledger mode:@"agent" window:key]);
        advance(.04);
        p=MZIndicators()[key];
        MZShowPoint(moved,rev,windowPoint(moved[@"bounds"],@.5,@.25));
        advance(.04);
        assert(p.visible && !p.mark.pointing && !p.mark.remote);
        MZShowPoint(moved,p.revision,windowPoint(moved[@"bounds"],@.5,@.25));
        advance(.04);
        assert(p.mark.pointing);
        advance(1.85);
        assert(!p.mark.pointing);
        assert([ledger toggle:key revision:p.revision]);
        assert([ledger mode:@"stopped" window:other]);
        advance(.04);
        assert(!MZIndicators().count && !p.visible);
        [NSNotificationCenter.defaultCenter removeObserver:token];
        [a close]; [b close];
        puts("macOS: two click-through overlays, pointer geometry, expiry, resize, takeover and release passed");
    }
    return 0;
}
