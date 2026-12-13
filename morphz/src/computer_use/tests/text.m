// Two real background AppKit documents. macOS resolves AX calls to our own
// process on the caller's thread, so run the receiver on the main queue.
// No system permission, foreground window, clipboard or input event required.
#import "../macos.m"
#import <assert.h>

static void pages(void) {
    NSString *sample=@"甲🌱乙😃🌷丙";
    __block NSUInteger calls=0;
    ReadRange read=^NSString *(NSUInteger start,NSUInteger count) {
        calls++;
        assert(count<=4);
        return [sample substringWithRange:NSMakeRange(start,count)];
    };
    NSUInteger pos=0;
    NSMutableString *result=[NSMutableString string];
    while (YES) {
        NSDictionary *page=textPage(sample.length,pos,2,read);
        assert(!page[@"error"] && [page[@"offset"] unsignedIntegerValue]==pos);
        assert([page[@"text"] canBeConvertedToEncoding:NSUTF8StringEncoding]);
        [result appendString:page[@"text"]];
        if (![page[@"has_more"] boolValue]) { assert(!page[@"next"]); break; }
        assert([page[@"next"] unsignedIntegerValue]>pos);
        pos=[page[@"next"] unsignedIntegerValue];
    }
    assert([result isEqual:sample]);
    assert(textPage(sample.length,2,2,read)[@"error"]);
    assert([textPage(sample.length,sample.length,2,read)[@"text"] isEqual:@""]);
    assert(exactText(sample.length,1,@"🌱",read));
    assert(!exactText(sample.length,1,@"🌷",read));
    NSUInteger before=calls;
    assert(textPage(sample.length,sample.length+1,2,read)[@"error"]);
    assert(textPage(sample.length,0,2049,read)[@"error"]);
    assert(!exactText(sample.length,sample.length,@"x",read));
    assert(!exactText(sample.length,1,@"",read));
    assert(before==calls);
    NSDictionary *slice=textPage(10000000,100012,2048,^NSString *(NSUInteger start, NSUInteger count){
        assert(start>=100011 && count<=2050);
        return [@"" stringByPaddingToLength:count withString:@"x" startingAtIndex:0];
    });
    assert([slice[@"next"] unsignedIntegerValue]==102060);
}

static NSTextView *document(NSString *title,NSString *body) {
    NSWindow *w=[[NSWindow alloc] initWithContentRect:NSMakeRect(80,60,460,240)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    w.title=title;
    NSTextView *view=[[NSTextView alloc] initWithFrame:w.contentView.bounds];
    view.string=body;
    [w.contentView addSubview:view];
    w.alphaValue=0;
    [w orderBack:nil];
    return view;
}

static id documentElement(NSString *title) {
    id app=CFBridgingRelease(AXUIElementCreateApplication(getpid()));
    for (id root in children(app,@"AXWindows",0,8)) {
        if (![attribute(root,@"AXTitle") isEqual:title]) continue;
        for (NSDictionary *row in controls(root,nil)[@"elements"]) {
            if (![row[@"role"] isEqual:@"AXTextArea"]) continue;
            assert([row[@"range_editable"] boolValue]);
            id element=resolvePath(root,row[@"element"]);
            assert(belongs(element,root));
            return element;
        }
    }
    return nil;
}

int main(void) {
    @autoreleasepool {
        pages();
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [NSApp finishLaunching];
        NSTextView *one=document(@"One",@"甲🌱乙");
        NSTextView *two=document(@"Two",@"A🌱B");
        dispatch_async(dispatch_get_main_queue(),^{
            id a=documentElement(@"One"),b=documentElement(@"Two");
            assert(a && b && ![a isEqual:b]);
            id root=attribute(a,@"AXWindow");
            assert(textInputFocused(a,root));
            assert(!textInputFocused(nil,root) && !textInputFocused(b,root));
            assert(!textInputFocused(root,root));
            one.editable=NO;
            assert(!textInputFocused(a,root));
            one.editable=YES;
            assert([textLength(a) intValue]==4 && [textRange(b,1,2) isEqual:@"🌱"]);
            NSDictionary *change=@{@"old_text":@"🌱",@"offset":@1,@"text":@"成林"};
            BOOL (^valid)(void)=^BOOL{return YES;};
            assert([editRange(change,a,4,valid)[@"delivered"] boolValue]);
            assert([one.string isEqual:@"甲成林乙"] && [two.string isEqual:@"A🌱B"]);
            assert([editRange(change,a,4,valid)[@"error"] isEqual:@"text_changed_observe_again"]);
            __block int checks=0;
            assert([editRange(change,b,4,^BOOL{return ++checks==1;})[@"error"]
                    isEqual:@"selection_changed_observe_again"]);
            assert([two.string isEqual:@"A🌱B"]);
            assert([editRange(change,b,4,valid)[@"delivered"] boolValue]);
            assert([textRange(a,0,4) isEqual:@"甲成林乙"] && [two.string isEqual:@"A成林B"]);
            assert(!one.window.isKeyWindow && !two.window.isKeyWindow);
            puts("macOS: paged UTF-16, stale edits and independent AX writes in two background documents passed");
            exit(0);
        });
        [NSApp run];
        return 1;
    }
}
