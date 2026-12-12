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
        events=record(@{@"action":@"shortcut",@"modifiers":@[@"bad"],@"key":@"z"},all,NO);
        assert(!events.count);
        events=record(@{@"action":@"type",@"text":@"中文ABC"},all,YES);
        assert(events.count==2);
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
        puts("macOS: pointer event sequences, occlusion, shortcuts and private pasteboard pages passed");
    }
}
