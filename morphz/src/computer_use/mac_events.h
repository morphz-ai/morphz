// A gesture is delivered as one operation to the original process. Event
// generation is independent of dispatch so tests never inject system events.
#import <ApplicationServices/ApplicationServices.h>
#import <AppKit/AppKit.h>

typedef void (^MZPost)(CGEventRef);
typedef BOOL (^MZCheck)(CGPoint);
typedef void (^MZDelay)(NSTimeInterval);
static CGPoint windowPoint(NSArray<NSNumber *> *bounds, NSNumber *x, NSNumber *y) {
    return CGPointMake(bounds[0].doubleValue + bounds[2].doubleValue*x.doubleValue,
                       bounds[1].doubleValue + bounds[3].doubleValue*y.doubleValue);
}
static BOOL validPoint(NSNumber *x, NSNumber *y) {
    return x && y && x.doubleValue >= 0 && x.doubleValue < 1 &&
           y.doubleValue >= 0 && y.doubleValue < 1;
}

// A raw CGEvent sent to a PID reaches the application with windowNumber=0.
// AppKit then has no recipient for the click. Bind the event *after* global
// hit testing and keep dispatch scoped to this PID, even when focus changes.
// CGEventPostToPid delivers the location in the target window's coordinate
// space for events carrying a window number. NSEvent's factory for a foreign
// window flips Y about the main display. Encode the top-left window offset,
// not the global point used by AX. Otherwise the receiver adds the window
// origin again, even though the process and window numbers are correct.
static CGEventRef pointerForWindow(CGEventRef raw, NSDictionary *window) CF_RETURNS_RETAINED {
    NSInteger number=[window[@"number"] integerValue];
    NSArray *bounds=window[@"bounds"];
    if (number<=0 || bounds.count!=4) return NULL;
    CGPoint global=CGEventGetLocation(raw);
    CGPoint offset=CGPointMake(global.x-[bounds[0] doubleValue],global.y-[bounds[1] doubleValue]);
    if (offset.x<0 || offset.y<0 || offset.x>=[bounds[2] doubleValue] || offset.y>=[bounds[3] doubleValue])
        return NULL;
    NSPoint location=NSMakePoint(offset.x,CGRectGetHeight(CGDisplayBounds(CGMainDisplayID()))-offset.y);
    CGEventType type=CGEventGetType(raw);
    BOOL wheel=type==kCGEventScrollWheel;
    NSEventType mouse=wheel?NSEventTypeMouseMoved:(NSEventType)type;
    NSInteger count=wheel?0:CGEventGetIntegerValueField(raw,kCGMouseEventClickState);
    NSEvent *event=[NSEvent mouseEventWithType:mouse location:location modifierFlags:0
        timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:number context:nil
        eventNumber:0 clickCount:count
        pressure:(mouse==NSEventTypeLeftMouseUp||mouse==NSEventTypeRightMouseUp||mouse==NSEventTypeMouseMoved)?0:1];
    if (!event.CGEvent || event.windowNumber!=number) return NULL;
    CGEventRef result=CGEventCreateCopy(event.CGEvent);
    if (!result) return NULL;
    if (wheel) {
        CGEventSetType(result,type);
        const CGEventField fields[]={kCGScrollWheelEventIsContinuous,kCGScrollWheelEventDeltaAxis1,
            kCGScrollWheelEventDeltaAxis2,kCGScrollWheelEventPointDeltaAxis1,kCGScrollWheelEventPointDeltaAxis2};
        for (size_t i=0;i<sizeof fields/sizeof fields[0];i++)
            CGEventSetIntegerValueField(result,fields[i],CGEventGetIntegerValueField(raw,fields[i]));
        CGEventSetDoubleValueField(result,kCGScrollWheelEventFixedPtDeltaAxis1,CGEventGetDoubleValueField(raw,kCGScrollWheelEventFixedPtDeltaAxis1));
        CGEventSetDoubleValueField(result,kCGScrollWheelEventFixedPtDeltaAxis2,CGEventGetDoubleValueField(raw,kCGScrollWheelEventFixedPtDeltaAxis2));
    } else {
        CGEventSetIntegerValueField(result,kCGMouseEventDeltaX,CGEventGetIntegerValueField(raw,kCGMouseEventDeltaX));
        CGEventSetIntegerValueField(result,kCGMouseEventDeltaY,CGEventGetIntegerValueField(raw,kCGMouseEventDeltaY));
    }
    CGEventSetIntegerValueField(result,kCGMouseEventWindowUnderMousePointer,number);
    CGEventSetIntegerValueField(result,kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent,number);
    return result;
}

static NSString *sendPointer(NSDictionary *request, NSArray *bounds, MZCheck check, MZPost post, MZDelay delay) {
    NSString *action = request[@"action"];
    if (!validPoint(request[@"x"],request[@"y"])) return @"invalid_point";
    CGPoint start = windowPoint(bounds,request[@"x"],request[@"y"]);
    if (!check(start)) return @"point_unavailable";
    BOOL horizontal = [action isEqual:@"horizontal_scroll"];
    if (horizontal || [action isEqual:@"scroll"] || [action isEqual:@"hover"]) {
        int delta = [request[@"delta"] intValue];
        CGEventRef event;
        if ([action isEqual:@"hover"]) {
            event = CGEventCreateMouseEvent(NULL,kCGEventMouseMoved,start,kCGMouseButtonLeft);
        } else {
            if (!delta || delta < -4096 || delta > 4096) return @"invalid_delta";
            event = horizontal ? CGEventCreateScrollWheelEvent(NULL,kCGScrollEventUnitPixel,2,0,delta)
                               : CGEventCreateScrollWheelEvent(NULL,kCGScrollEventUnitPixel,1,delta);
        }
        if (!event) return @"event_creation_failed";
        CGEventSetLocation(event,start);
        CGEventSetFlags(event,0);
        post(event);
        CFRelease(event);
        return nil;
    }
    BOOL right = [action isEqual:@"right_click"];
    BOOL twice = [action isEqual:@"double_click"];
    BOOL drag = [action isEqual:@"drag"];
    BOOL hold = [action isEqual:@"long_press"];
    if (!right && !twice && !drag && !hold && ![action isEqual:@"click"]) return @"unknown_pointer";
    CGPoint end = start;
    if (drag) {
        if (!validPoint(request[@"end_x"], request[@"end_y"])) return @"invalid_drag";
        end = windowPoint(bounds,request[@"end_x"],request[@"end_y"]);
        if (!check(end) || !check(start)) return @"point_unavailable";
    }
    CGMouseButton button = right ? kCGMouseButtonRight : kCGMouseButtonLeft;
    for (int count=1; count <= (twice?2:1); ++count) {
        if (count>1) {
            delay(0.035);
            if (!check(start)) return @"gesture_interrupted_check_result";
        }
        CGEventRef down = CGEventCreateMouseEvent(NULL,right?kCGEventRightMouseDown:kCGEventLeftMouseDown,start,button);
        CGEventRef up = CGEventCreateMouseEvent(NULL,right?kCGEventRightMouseUp:kCGEventLeftMouseUp,start,button);
        if (!down || !up) {
            if (down) CFRelease(down);
            if (up) CFRelease(up);
            return @"event_creation_failed";
        }
        CGEventSetIntegerValueField(down,kCGMouseEventClickState,count);
        CGEventSetIntegerValueField(up,kCGMouseEventClickState,count);
        CGEventSetFlags(down,0);
        CGEventSetFlags(up,0);
        CGPoint last = start;
        BOOL completed = YES;
        @try {
            post(down);
            if (hold) {
                for (int i=0;i<12;i++) {
                    delay(0.05);
                    if (!check(start)) {completed = NO; break;}
                }
            }
            if (drag) {
                for (int step=1;step<=12;step++) {
                    delay(0.016);
                    double t = step/12.0;
                    CGPoint next = CGPointMake(start.x+(end.x-start.x)*t,start.y+(end.y-start.y)*t);
                    if (!check(next)) {completed=NO; break;}
                    CGEventRef move = CGEventCreateMouseEvent(NULL,kCGEventLeftMouseDragged,next,button);
                    if (!move) {completed=NO; break;}
                    CGEventSetFlags(move,0);
                    CGEventSetIntegerValueField(move,kCGMouseEventDeltaX,llround(next.x-last.x));
                    CGEventSetIntegerValueField(move,kCGMouseEventDeltaY,llround(next.y-last.y));
                    last=next;
                    post(move);
                    CFRelease(move);
                }
            }
        } @finally {
            // Never leave the button down or redirect the terminal event
            // to a new application if focus changed partway through.
            CGEventSetLocation(up,last);
            CGEventSetTimestamp(up,clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
            post(up);
            CFRelease(up);
            CFRelease(down);
        }
        if (!completed) return @"gesture_interrupted_check_result";
    }
    return nil;
}

static NSDictionary<NSString *, NSNumber *> *keyTable(void) {
    static NSDictionary *table;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        table=@{@"a":@0,@"s":@1,@"d":@2,@"f":@3,@"h":@4,@"g":@5,@"z":@6,@"x":@7,@"c":@8,@"v":@9,
            @"b":@11,@"q":@12,@"w":@13,@"e":@14,@"r":@15,@"y":@16,@"t":@17,@"1":@18,@"2":@19,
            @"3":@20,@"4":@21,@"6":@22,@"5":@23,@"=":@24,@"9":@25,@"7":@26,@"-":@27,@"8":@28,
            @"0":@29,@"]":@30,@"o":@31,@"u":@32,@"[":@33,@"i":@34,@"p":@35,@"enter":@36,
            @"l":@37,@"j":@38,@"'":@39,@"k":@40,@";":@41,@"\\":@42,@",":@43,@"/":@44,@"n":@45,
            @"m":@46,@".":@47,@"tab":@48,@"space":@49,@"`":@50,@"backspace":@51,@"escape":@53,
            @"f1":@122,@"f2":@120,@"f3":@99,@"f4":@118,@"f5":@96,@"f6":@97,@"f7":@98,
            @"f8":@100,@"f9":@101,@"f10":@109,@"f11":@103,@"f12":@111,@"home":@115,@"end":@119,
            @"page_up":@116,@"page_down":@121,@"delete":@117,@"left":@123,@"right":@124,@"down":@125,@"up":@126};
    });
    return table;
}

static BOOL sendUnicodeChunk(NSString *chunk, MZPost post) {
    if (!chunk.length) return YES;
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
    BOOL ok = down && up;
    if (ok) {
        UniChar chars[20];
        NSUInteger len = MIN(chunk.length, (NSUInteger)20);
        [chunk getCharacters:chars range:NSMakeRange(0, len)];
        CGEventSetFlags(down, 0);
        CGEventSetFlags(up, 0);
        CGEventKeyboardSetUnicodeString(down, len, chars);
        CGEventKeyboardSetUnicodeString(up, len, chars);
        post(down);
        post(up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return ok;
}

static BOOL sendReturnKey(MZPost post) {
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, 36, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, 36, false);
    BOOL ok = down && up;
    if (ok) {
        CGEventSetFlags(down, 0);
        CGEventSetFlags(up, 0);
        post(down);
        post(up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return ok;
}

static NSString *sendKeys(NSDictionary *request, MZPost post) {
    NSString *action=request[@"action"];
    NSString *name=request[@"key"] ?: @"";
    BOOL text=[action isEqual:@"type"];
    if (text) {
        NSString *s=request[@"text"];
        if (![s isKindOfClass:NSString.class] || !s.length || s.length>256) return @"invalid_text";
        // macOS Quartz silently truncates a single CGEvent Unicode payload past ~20 UniChars.
        // Chunk safely at 16 UTF-16 code units without splitting surrogate pairs, and emit
        // Return (keyCode 36) for embedded newlines.
        NSUInteger idx = 0;
        while (idx < s.length) {
            unichar ch = [s characterAtIndex:idx];
            if (ch == '\r' || ch == '\n') {
                if (!sendReturnKey(post)) return @"event_creation_failed";
                if (ch == '\r' && idx + 1 < s.length && [s characterAtIndex:idx + 1] == '\n') idx++;
                idx++;
                continue;
            }
            NSUInteger end = idx;
            while (end < s.length && end - idx < 16) {
                unichar next = [s characterAtIndex:end];
                if (next == '\r' || next == '\n') break;
                if (CFStringIsSurrogateHighCharacter(next) && end + 1 < s.length) {
                    if (end - idx + 2 > 16 && end > idx) break;
                    end += 2;
                } else {
                    end += 1;
                }
            }
            if (!sendUnicodeChunk([s substringWithRange:NSMakeRange(idx, end - idx)], post))
                return @"event_creation_failed";
            idx = end;
        }
        return nil;
    }
    CGEventFlags flags=0;
    if ([action isEqual:@"shortcut"]) {
        for (NSString *mod in request[@"modifiers"]) {
            CGEventFlags flag = ([mod isEqual:@"command"] || [mod isEqual:@"primary"] || [mod isEqual:@"meta"]) ? kCGEventFlagMaskCommand :
                [mod isEqual:@"control"] ? kCGEventFlagMaskControl :
                ([mod isEqual:@"option"] || [mod isEqual:@"alt"]) ? kCGEventFlagMaskAlternate :
                [mod isEqual:@"shift"] ? kCGEventFlagMaskShift : 0;
            if (!flag || (flags & flag)) return @"unknown_modifier";
            flags |= flag;
        }
        if (!flags) return @"modifiers_required";
    } else if ([action isEqual:@"key"]) {
        NSString *alias = @{@"save":@"s",@"select_all":@"a",@"copy":@"c",@"cut":@"x",
                           @"paste":@"v",@"undo":@"z",@"redo":@"z"}[name];
        if (alias) {
            flags = kCGEventFlagMaskCommand;
            if ([name isEqual:@"redo"]) flags |= kCGEventFlagMaskShift;
            name = alias;
        }
    } else return @"unknown_action";
    NSNumber *code = keyTable()[name];
    if (!code) return @"unknown_key";
    CGEventRef down = CGEventCreateKeyboardEvent(NULL,code.unsignedShortValue,true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL,code.unsignedShortValue,false);
    if (down && up) {
        CGEventSetFlags(down,flags);
        CGEventSetFlags(up,flags);
        post(down);
        post(up);
    }
    BOOL ok=down && up;
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return ok ? nil : @"event_creation_failed";
}
