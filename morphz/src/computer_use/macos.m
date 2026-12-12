// Isolated Cocoa bridge. All service calls arrive on a blocking worker thread.
// Only explicit operations can focus an app or access a plain text clipboard.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <libproc.h>

static NSDictionary *failure(NSString *reason) { return @{@"error":reason}; }

static BOOL unlocked(void) {
    NSDictionary *s = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    return s && [s[(__bridge NSString *)kCGSessionOnConsoleKey] boolValue]
        && [s[(__bridge NSString *)kCGSessionLoginDoneKey] boolValue]
        && ![s[@"CGSSessionScreenIsLocked"] boolValue];
}

static NSString *shortText(id raw) {
    if (![raw isKindOfClass:NSString.class]) return @"";
    NSString *s = raw;
    if (s.length <= 256) return s;
    return [[s substringWithRange:[s rangeOfComposedCharacterSequencesForRange:NSMakeRange(0,255)]]
        stringByAppendingString:@"…"];
}

static NSArray *rect(CGRect b) {
    return @[@(b.origin.x),@(b.origin.y),@(b.size.width),@(b.size.height)];
}

// A CGWindowID is recycled. Bind it to the owning process incarnation too.
static NSDictionary *describe(NSDictionary *info) {
    NSNumber *wid = info[(__bridge NSString *)kCGWindowNumber];
    NSNumber *pid = info[(__bridge NSString *)kCGWindowOwnerPID];
    if (!wid || !pid || [info[(__bridge NSString *)kCGWindowLayer] intValue] != 0
        || ![info[(__bridge NSString *)kCGWindowIsOnscreen] boolValue]
        || [info[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0) return nil;
    struct proc_bsdinfo bsd = {};
    if (proc_pidinfo(pid.intValue, PROC_PIDTBSDINFO, 0, &bsd, sizeof bsd) != sizeof bsd) return nil;
    CGRect b;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)
        info[(__bridge NSString *)kCGWindowBounds], &b) || CGRectIsEmpty(b)) return nil;
    NSString *key = [NSString stringWithFormat:@"%@-%@-%llu-%llu",wid,pid,
        (unsigned long long)bsd.pbi_start_tvsec,(unsigned long long)bsd.pbi_start_tvusec];
    return @{@"window":key, @"pid":pid, @"number":wid, @"bounds":rect(b),
        @"app":shortText(info[(__bridge NSString *)kCGWindowOwnerName]),
        @"title":shortText(info[(__bridge NSString *)kCGWindowName])};
}

static NSDictionary *lookup(NSString *key) {
    CGWindowID wid = (CGWindowID)key.longLongValue;
    if (!wid) return nil;
    NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,wid));
    NSDictionary *w = describe(rows.firstObject);
    return [w[@"window"] isEqual:key] ? w : nil;
}

static NSDictionary *windows(NSDictionary *request) {
    NSString *cursor = request[@"after"];
    NSDictionary *prev = cursor ? lookup(cursor) : nil;
    if (cursor && !prev) return failure(@"window_cursor_expired");
    CGWindowListOption opts = prev ? kCGWindowListOptionOnScreenBelowWindow : kCGWindowListOptionOnScreenOnly;
    NSArray *rows = CFBridgingRelease(CGWindowListCopyWindowInfo(opts | kCGWindowListExcludeDesktopElements,
        [prev[@"number"] unsignedIntValue]));
    if (!rows) return failure(@"window_server_unavailable");
    NSMutableArray *out = [NSMutableArray array];
    for (NSDictionary *row in rows) {
        NSDictionary *w = describe(row);
        if (!w) continue;
        if (out.count == 16) return @{@"windows":out,@"after":out.lastObject[@"window"]};
        [out addObject:w];
    }
    return @{@"windows":out};
}

static id attribute(id obj, NSString *name) {
    if (!obj) return nil;
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue((__bridge AXUIElementRef)obj,(__bridge CFStringRef)name,
            &value) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(value);
}

static NSArray *children(id el, NSString *name, NSUInteger start, NSUInteger count) {
    CFArrayRef result = NULL;
    if (!el || AXUIElementCopyAttributeValues((__bridge AXUIElementRef)el,
        (__bridge CFStringRef)name, start, count, &result) != kAXErrorSuccess) return @[];
    return CFBridgingRelease(result) ?: @[];
}

static NSArray *elementBounds(id el) {
    id p = attribute(el, @"AXPosition"), s = attribute(el, @"AXSize");
    CGPoint origin;
    CGSize size;
    if (!p || !s || CFGetTypeID((__bridge CFTypeRef)p) != AXValueGetTypeID()
        || CFGetTypeID((__bridge CFTypeRef)s) != AXValueGetTypeID()
        || !AXValueGetValue((__bridge AXValueRef)p,kAXValueCGPointType,&origin)
        || !AXValueGetValue((__bridge AXValueRef)s,kAXValueCGSizeType,&size)) return nil;
    return rect((CGRect){origin, size});
}

static id windowElement(id app, NSDictionary *win) {
    id found = nil;
    NSArray *items = children(app,@"AXWindows",0,65);
    if (items.count > 64) return nil;
    for (id el in items) {
        if (![elementBounds(el) isEqual:win[@"bounds"]]) continue;
        if ([win[@"title"] length] && ![shortText(attribute(el,@"AXTitle")) isEqual:win[@"title"]]) continue;
        if (found) return nil; // no guess between overlapping windows
        found = el;
    }
    return found;
}

static BOOL secure(id el) {
    return [attribute(el,@"AXSubrole") isEqual:@"AXSecureTextField"]
        || [attribute(el,@"AXProtectedContent") boolValue];
}

static BOOL canWrite(id el) {
    Boolean writable = false;
    return AXUIElementIsAttributeSettable((__bridge AXUIElementRef)el,kAXValueAttribute,
        &writable) == kAXErrorSuccess && writable;
}

static BOOL belongs(id element,id root) {
    id parent=attribute(element,@"AXWindow");
    return root && parent && CFEqual((__bridge CFTypeRef)root,(__bridge CFTypeRef)parent);
}

static NSDictionary *describeElement(id el, NSString *path) {
    id enabled = attribute(el,@"AXEnabled");
    return @{@"element":path, @"role":shortText(attribute(el,@"AXRole")),
        @"label":shortText(attribute(el,@"AXTitle") ?: attribute(el,@"AXDescription")),
        @"identifier":shortText(attribute(el,@"AXIdentifier")),
        @"bounds":elementBounds(el) ?: @[], @"enabled":enabled ?: NSNull.null,
        @"writable":@(canWrite(el))};
}

static id resolvePath(id root, NSString *path) {
    if (!path.length) return root;
    for (NSString *part in [path componentsSeparatedByString:@"."]) {
        root = children(root,@"AXChildren",part.integerValue,1).firstObject;
        if (!root) return nil;
    }
    return root;
}

// A cursor is the path to the next child. The page resumes at that child,
// walking up the path at the end of a sibling list. No unbounded AX tree copy.
static NSDictionary *controls(id root, NSString *cursor) {
    NSMutableArray *page = [NSMutableArray array];
    NSMutableArray *stack = [NSMutableArray arrayWithObject:root];
    NSMutableArray<NSNumber *> *indices = [NSMutableArray array];
    NSArray *parts = cursor ? [cursor componentsSeparatedByString:@"."] : @[@"0"];
    for (NSString *part in parts) {
        if (indices.count) {
            id child = children(stack.lastObject,@"AXChildren",indices.lastObject.integerValue,1).firstObject;
            if (!child) return failure(@"element_cursor_expired");
            [stack addObject:child];
        }
        [indices addObject:@(part.integerValue)];
    }
    BOOL limited = NO;
    for (int i=0; stack.count && i<96; i++) {
        NSUInteger index = indices.lastObject.integerValue;
        id el = children(stack.lastObject,@"AXChildren",index,1).firstObject;
        if (!el) {
            [stack removeLastObject];
            [indices removeLastObject];
            if (indices.count) indices[indices.count-1] = @(indices.lastObject.integerValue+1);
            continue;
        }
        if (page.count == 24) break;
        if (!secure(el)) {
            [page addObject:describeElement(el,[indices componentsJoinedByString:@"."])];
            if (indices.count < 24) {
                [stack addObject:el];
                [indices addObject:@0];
                continue;
            }
            limited = YES;
        }
        indices[indices.count-1] = @(index+1);
    }
    NSMutableDictionary *result = [@{@"elements":page,@"depth_limited":@(limited)} mutableCopy];
    if (indices.count) result[@"cursor"] = [indices componentsJoinedByString:@"."];
    return result;
}

static NSDictionary *snapshot(NSDictionary *win, NSUInteger maxSide) API_AVAILABLE(macos(14.0)) {
    if (NSThread.isMainThread) return failure(@"capture_needs_worker");
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block NSDictionary *answer = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content, NSError *error) {
        SCWindow *window = nil;
        for (SCWindow *item in content.windows) {
            if (item.windowID == [win[@"number"] unsignedIntValue]
                && item.owningApplication.processID == [win[@"pid"] intValue]) { window=item; break; }
        }
        if (!window || error || !unlocked()) { dispatch_semaphore_signal(ready); return; }
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
        SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
        CGFloat length = MAX(window.frame.size.width,window.frame.size.height);
        CGFloat scale = MIN(1.0,maxSide/MAX(1.0,length));
        config.width = MAX(1,round(window.frame.size.width*scale));
        config.height = MAX(1,round(window.frame.size.height*scale));
        config.showsCursor = NO;
        config.ignoreShadowsSingleWindow = YES;
        config.scalesToFit = YES;
        [SCScreenshotManager captureImageWithFilter:filter configuration:config
            completionHandler:^(CGImageRef image, NSError *captureError) {
            @autoreleasepool {
                if (image && !captureError && unlocked()) {
                    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
                    NSData *jpeg = [rep representationUsingType:NSBitmapImageFileTypeJPEG
                        properties:@{NSImageCompressionFactor:@0.74}];
                    if (jpeg && jpeg.length <= 2*1024*1024) {
                        answer=@{@"width":@(CGImageGetWidth(image)),@"height":@(CGImageGetHeight(image)),
                            @"jpeg":[jpeg base64EncodedStringWithOptions:0]};
                    }
                }
                dispatch_semaphore_signal(ready);
            }
        }];
    }];
    if (dispatch_semaphore_wait(ready,dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC)))
        return failure(@"capture_timeout");
    return answer ?: failure(@"capture_failed");
}

static BOOL front(id app, id root, pid_t pid) {
    return [NSWorkspace sharedWorkspace].frontmostApplication.processIdentifier == pid
        && [attribute(app,@"AXFocusedWindow") isEqual:root]
        && !secure(attribute(app,@"AXFocusedUIElement"));
}

#import "mac_events.h"
#import "mac_operations.h"

static NSDictionary *physicalInput(NSDictionary *request, NSDictionary *win, id app, id root) {
    pid_t pid=[win[@"pid"] intValue];
    if (!front(app,root,pid)) return failure(@"foreground_required");
    NSString *action=request[@"action"];
    if ([action isEqual:@"menu_pick"] || [action isEqual:@"menu_item"])
        return menuAction(request,app,root,pid);
    if ([action isEqual:@"clipboard_read"] || [action isEqual:@"clipboard_write"])
        return clipboard(request,NSPasteboard.generalPasteboard);
    NSString *error=nil;
    if (request[@"x"]) {
        id system=CFBridgingRelease(AXUIElementCreateSystemWide());
        AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)system,0.15);
        MZCheck check=^BOOL(CGPoint point) {
            if (!unlocked() || !AXIsProcessTrusted() || !CGPreflightScreenCaptureAccess() ||
                !front(app,root,pid) || ![lookup(win[@"window"]) isEqual:win]) return NO;
            AXUIElementRef element=NULL;
            if (AXUIElementCopyElementAtPosition((__bridge AXUIElementRef)system,point.x,point.y,&element)
                    != kAXErrorSuccess) return NO;
            id hit=CFBridgingRelease(element);
            return belongs(hit,root) && !secure(hit);
        };
        __block BOOL failed=NO;
        MZPost post=^(CGEventRef raw) {
            CGEventRef event=pointerForWindow(raw,win);
            if (!event) {failed=YES;return;}
            CGEventPostToPid(pid,event);
            CFRelease(event);
        };
        error=sendPointer(request,win[@"bounds"],check,post,^(NSTimeInterval duration) {
            [NSThread sleepForTimeInterval:duration];
        });
        if (failed) return failure(@"window_event_unavailable_check_result");
    } else {
        if (![lookup(win[@"window"]) isEqual:win] || !front(app,root,pid))
            return failure(@"input_precondition_changed");
        error=sendKeys(request,^(CGEventRef event) { CGEventPostToPid(pid,event); });
    }
    return error ? failure(error) : delivered();
}

static NSDictionary *run(NSDictionary *request) {
    NSString *action = request[@"action"];
    BOOL available = NO;
    if (@available(macOS 14.0,*)) available = YES;
    if ([action isEqual:@"status"]) {
        return @{@"protocol":@2,@"platform":@"macos",@"supported":@(available),@"locked":@((BOOL)!unlocked()),
            @"screen_capture":@(CGPreflightScreenCaptureAccess()),@"accessibility":@((BOOL)AXIsProcessTrusted())};
    }
    if (!unlocked()) return failure(@"screen_locked");
    if (!CGPreflightScreenCaptureAccess()) return failure(@"screen_recording_permission_required");
    if ([action isEqual:@"windows"]) return windows(request);
    if ([action isEqual:@"displays"]) return displayList();
    if ([action isEqual:@"launch"]) {
        if (!AXIsProcessTrusted()) return failure(@"accessibility_permission_required");
        return launchApp(request[@"bundle_id"]);
    }
    NSDictionary *win = lookup(request[@"window"]);
    if (!win) return failure(@"window_unavailable");
    if (request[@"expected"] && ![win isEqual:request[@"expected"]]) return failure(@"window_changed");
    BOOL preview = [action isEqual:@"preview"];
    BOOL observe = [action isEqual:@"observe"];
    if (observe || preview) {
        if (@available(macOS 14.0,*)) {
            NSDictionary *image = snapshot(win,[request[@"max_side"] unsignedIntegerValue]);
            if (image[@"error"]) return image;
            NSMutableDictionary *out = [image mutableCopy];
            out[@"source"] = win;
            if ((observe || [request[@"operator"] boolValue]) && AXIsProcessTrusted()) {
                id app = CFBridgingRelease(AXUIElementCreateApplication([win[@"pid"] intValue]));
                AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app,0.25);
                id root = windowElement(app,win);
                if (root) {
                    if (observe) [out addEntriesFromDictionary:controls(root,request[@"cursor"])];
                    BOOL foreground=front(app,root,[win[@"pid"] intValue]);
                    out[@"foreground"]=@(foreground);
                    id menu=foreground ? shownMenu(app,root) : nil;
                    if (menu) menuPage(out,menu,[request[@"menu_offset"] unsignedIntegerValue]);
                } else out[@"accessibility"] = @"window_not_identified";
            }
            if (!unlocked() || !CGPreflightScreenCaptureAccess() || ![lookup(win[@"window"]) isEqual:win])
                return failure(@"window_changed");
            return out;
        }
        return failure(@"requires_macos_14");
    }
    if (!AXIsProcessTrusted()) return failure(@"accessibility_permission_required");
    if (!request[@"expected"]) return failure(@"observe_first");
    id app = CFBridgingRelease(AXUIElementCreateApplication([win[@"pid"] intValue]));
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app,0.35);
    id root = windowElement(app,win);
    if (!root) return failure(@"window_not_identified");
    if (![lookup(win[@"window"]) isEqual:win] || !unlocked() || !AXIsProcessTrusted()
        || !CGPreflightScreenCaptureAccess()) return failure(@"input_precondition_changed");
    if ([@[@"focus",@"move_window",@"resize_window",@"minimize",@"zoom"] containsObject:action])
        return manageWindow(request,root,[win[@"pid"] intValue]);
    if ([action isEqual:@"press"] || [action isEqual:@"show_menu"] || [action isEqual:@"set_value"]) {
        NSString *path = request[@"element"];
        id el = resolvePath(root,path);
        if (!el || secure(el) || ![describeElement(el,path) isEqual:request[@"expected_element"]]
            || !belongs(el,root)
            || ![lookup(win[@"window"]) isEqual:win] || !unlocked()) return failure(@"element_changed");
        if ([action isEqual:@"set_value"] && !canWrite(el)) return failure(@"element_read_only");
        if ([action isEqual:@"press"] && [attribute(el,@"AXEnabled") isEqual:@NO])
            return failure(@"element_disabled");
        AXError result;
        if ([action isEqual:@"press"]) {
            result=AXUIElementPerformAction((__bridge AXUIElementRef)el,kAXPressAction);
        } else if ([action isEqual:@"show_menu"]) {
            result=AXUIElementPerformAction((__bridge AXUIElementRef)el,kAXShowMenuAction);
        } else {
            result=AXUIElementSetAttributeValue((__bridge AXUIElementRef)el,kAXValueAttribute,
                (__bridge CFTypeRef)request[@"text"]);
        }
        if (result == kAXErrorCannotComplete) return failure(@"outcome_unknown_inspect_before_retry");
        return result == kAXErrorSuccess ? @{@"delivered":@YES} : failure(@"accessibility_action_unavailable");
    }
    return physicalInput(request,win,app,root);
}

char *morphz_computer_call(const char *payload) {
    @autoreleasepool {
        @try {
            NSData *data = [NSData dataWithBytes:payload length:strlen(payload)];
            NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            NSDictionary *result = request ? run(request) : failure(@"invalid_request");
            NSData *json = [NSJSONSerialization dataWithJSONObject:result options:0 error:nil];
            if (!json) return NULL;
            return strndup(json.bytes,json.length);
        } @catch (NSException *exception) {
            return NULL;
        }
    }
}
void morphz_computer_free(char *data) { free(data); }
