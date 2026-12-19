// macOS operations invoked on the helper's serial worker. Every window
// mutation starts from the window verified by run(), never the active app.
static NSDictionary *delivered(void) { return @{@"delivered":@YES}; }

static NSDictionary *displayList(void) {
    uint32_t count=0;
    if (CGGetActiveDisplayList(0,NULL,&count)!=kCGErrorSuccess || !count)
        return failure(@"display_list_unavailable");
    NSMutableData *ids=[NSMutableData dataWithLength:count*sizeof(CGDirectDisplayID)];
    CGDirectDisplayID *displays=ids.mutableBytes;
    if (CGGetActiveDisplayList(count,displays,&count)!=kCGErrorSuccess)
        return failure(@"display_list_unavailable");
    NSMutableArray *list=[NSMutableArray array];
    for (uint32_t index=0;index<count;index++) {
        CGDirectDisplayID display=displays[index];
        [list addObject:@{@"bounds":rect(CGDisplayBounds(display)),@"main":@(display==CGMainDisplayID())}];
    }
    return @{@"displays":list};
}

static NSDictionary *launchApp(NSString *bundleID) {
    if (!bundleID.length || [bundleID containsString:@"/"]) return failure(@"invalid_bundle_id");
    NSWorkspace *ws=NSWorkspace.sharedWorkspace;
    NSURL *url=[ws URLForApplicationWithBundleIdentifier:bundleID];
    if (!url.isFileURL || ![[NSBundle bundleWithURL:url].bundleIdentifier isEqual:bundleID])
        return failure(@"application_not_found");
    NSWorkspaceOpenConfiguration *options=[NSWorkspaceOpenConfiguration configuration];
    options.activates=NO;
    options.createsNewApplicationInstance=NO;
    options.promptsUserIfNeeded=NO;
    dispatch_semaphore_t ready=dispatch_semaphore_create(0);
    __block NSDictionary *result;
    [ws openApplicationAtURL:url configuration:options
           completionHandler:^(NSRunningApplication *app,NSError *error) {
        result = !error && [app.bundleIdentifier isEqual:bundleID] ?
            @{@"delivered":@YES,@"pid":@(app.processIdentifier)} : failure(@"launch_failed");
        dispatch_semaphore_signal(ready);
    }];
    if (dispatch_semaphore_wait(ready,dispatch_time(DISPATCH_TIME_NOW,4*NSEC_PER_SEC)))
        return failure(@"launch_unknown_check_windows");
    return result;
}

static NSDictionary *axResponse(AXError err) {
    if (err==kAXErrorCannotComplete) return failure(@"outcome_unknown_inspect_before_retry");
    return err==kAXErrorSuccess ? delivered() : failure(@"accessibility_action_unavailable");
}

static NSDictionary *manageWindow(NSDictionary *request,id root,pid_t pid) {
    NSString *action=request[@"action"];
    AXUIElementRef window=(__bridge AXUIElementRef)root;
    if ([action isEqual:@"focus"]) {
        NSRunningApplication *app=[NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (!app) return failure(@"activation_failed");
        if (!app.active) {
            BOOL activated = [app activateWithOptions:NSApplicationActivateAllWindows];
            if (!activated) {
                id axApp = CFBridgingRelease(AXUIElementCreateApplication(pid));
                if (axApp) {
                    AXUIElementSetAttributeValue((__bridge AXUIElementRef)axApp,
                        kAXFrontmostAttribute, kCFBooleanTrue);
                }
            }
        }
        return axResponse(AXUIElementPerformAction(window,kAXRaiseAction));
    }
    if ([action isEqual:@"minimize"])
        return axResponse(AXUIElementSetAttributeValue(window,kAXMinimizedAttribute,kCFBooleanTrue));
    if ([action isEqual:@"zoom"]) {
        id button=attribute(root,@"AXZoomButton");
        if (!button || !belongs(button,root)) return failure(@"zoom_unavailable");
        return axResponse(AXUIElementPerformAction((__bridge AXUIElementRef)button,kAXPressAction));
    }
    BOOL resize=[action isEqual:@"resize_window"];
    CGPoint point=CGPointMake([request[@"left"] doubleValue],[request[@"top"] doubleValue]);
    CGSize size=CGSizeMake([request[@"width"] doubleValue],[request[@"height"] doubleValue]);
    if (!resize) {
        // Do not strand the title bar on a disconnected display.
        NSArray *bounds=elementBounds(root);
        if (!bounds) return failure(@"window_bounds_unavailable");
        CGRect title=CGRectMake(point.x,point.y,[bounds[2] doubleValue],22);
        uint32_t count=0;
        CGDirectDisplayID screen;
        if (CGGetDisplaysWithRect(title,1,&screen,&count)!=kCGErrorSuccess || !count)
            return failure(@"window_outside_displays");
    }
    AXValueRef value = resize ? AXValueCreate(kAXValueCGSizeType,&size)
                              : AXValueCreate(kAXValueCGPointType,&point);
    if (!value) return failure(@"window_geometry_invalid");
    AXError err=AXUIElementSetAttributeValue(window,resize?kAXSizeAttribute:kAXPositionAttribute,value);
    CFRelease(value);
    return axResponse(err);
}

// Request only the plain string representation, never the pasteboard's other
// objects or file data. A continuation is meaningful only for one changeCount.
static NSDictionary *clipboard(NSDictionary *request, NSPasteboard *board) {
    if ([request[@"action"] isEqual:@"clipboard_write"]) {
        NSString *text=request[@"text"];
        if (!text.length) return failure(@"empty_text");
        NSPasteboardItem *item=[NSPasteboardItem new];
        if (![item setString:text forType:NSPasteboardTypeString]) return failure(@"invalid_text");
        [board clearContents];
        return [board writeObjects:@[item]] ? delivered() : failure(@"clipboard_write_unknown");
    }
    NSInteger version=board.changeCount;
    NSUInteger start=[request[@"offset"] unsignedIntegerValue];
    if (start && [request[@"revision"] integerValue]!=version) return failure(@"clipboard_changed");
    NSString *text=[board stringForType:NSPasteboardTypeString];
    if (!text) return failure(@"clipboard_no_plain_text");
    if (version!=board.changeCount || start>text.length ||
        (start<text.length && CFStringIsSurrogateLowCharacter([text characterAtIndex:start])))
        return failure(@"clipboard_changed");
    NSUInteger end=MIN(start+2048,text.length);
    if (end<text.length && CFStringIsSurrogateLowCharacter([text characterAtIndex:end])) end--;
    NSMutableDictionary *out=[@{@"text":[text substringWithRange:NSMakeRange(start,end-start)],
        @"revision":@(version),@"has_more":@(end<text.length)} mutableCopy];
    if (end<text.length) out[@"next"]=@(end);
    return out;
}

// A context menu is often a separate surface and therefore absent from
// a window screenshot. Read only a menu exposed by this foreground app.
static id shownMenu(id app,id root,id focused) {
    id menu=attribute(focused,@"AXShownMenuUIElement") ?: attribute(root,@"AXShownMenuUIElement")
        ?: attribute(app,@"AXShownMenuUIElement");
    if (!menu) {
        id role=attribute(focused,@"AXRole");
        if ([role isEqual:@"AXMenuItem"]) menu=attribute(focused,@"AXParent");
        else if ([role isEqual:@"AXMenu"]) menu=focused;
        // AppKit text views can expose the open context menu as the first
        // child of the focused editor without setting AXShownMenuUIElement.
        // Keep this bound to the observed window, including on selection.
        else if (([role isEqual:@"AXTextArea"] || [role isEqual:@"AXTextField"]) &&
                 belongs(focused,root) && !secure(focused)) {
            id child=children(focused,@"AXChildren",0,1).firstObject;
            if ([attribute(child,@"AXRole") isEqual:@"AXMenu"] &&
                [attribute(child,@"AXParent") isEqual:focused] && elementBounds(child))
                menu=child;
        }
    }
    if (![attribute(menu,@"AXRole") isEqual:@"AXMenu"]) return nil;
    pid_t owner=0,target=0;
    if (AXUIElementGetPid((__bridge AXUIElementRef)menu,&owner)!=kAXErrorSuccess ||
        AXUIElementGetPid((__bridge AXUIElementRef)app,&target)!=kAXErrorSuccess || owner!=target)
        return nil;
    return menu;
}

static NSDictionary *menuRecord(NSUInteger index,NSString *title,id enabled,NSArray *bounds) {
    if (!title.length) return nil;
    // The Runtime requires a JSON boolean. Boxing the int from unary !
    // produces a number and makes enabled items impossible to select.
    return @{@"index":@(index),@"title":title,@"enabled":[enabled isEqual:@NO] ? @NO : @YES,
        @"bounds":bounds ?: @[]};
}
static NSDictionary *menuEntry(id item, NSUInteger index) {
    return menuRecord(index,shortText(attribute(item,@"AXTitle")),attribute(item,@"AXEnabled"),elementBounds(item));
}
static void menuPage(NSMutableDictionary *result,id menu,NSUInteger start) {
    NSArray *items=children(menu,@"AXChildren",start,25);
    NSMutableArray *entries=[NSMutableArray array];
    for (NSUInteger i=0;i<MIN(24,items.count);i++) {
        NSDictionary *entry=menuEntry(items[i],start+i);
        if (entry) [entries addObject:entry];
    }
    result[@"menu"]=entries;
    result[@"menu_offset"]=@(start);
    if (items.count>24) result[@"menu_next"]=@(start+24);
}

static NSDictionary *menuAction(NSDictionary *request,id app,id root,pid_t pid) {
    id item=nil;
    if ([request[@"action"] isEqual:@"menu_item"]) {
        NSUInteger i=[request[@"index"] unsignedIntegerValue];
        item=children(shownMenu(app,root,attribute(app,@"AXFocusedUIElement")),@"AXChildren",i,1).firstObject;
        if (!item || ![menuEntry(item,i) isEqual:request[@"expected_menu_item"]])
            return failure(@"menu_item_changed");
    } else {
        id parent=attribute(app,@"AXMenuBar");
        for (NSString *title in request[@"menu_path"]) {
            item=nil;
            NSArray *entries=children(parent,@"AXChildren",0,129);
            if (entries.count>128) return failure(@"menu_too_large_use_visible_menu");
            for (id entry in entries) {
                if (![attribute(entry,@"AXTitle") isEqual:title]) continue;
                if (item) return failure(@"menu_item_ambiguous");
                item=entry;
            }
            if (!item) return failure(@"menu_item_not_found");
            parent=children(item,@"AXChildren",0,1).firstObject;
        }
    }
    if (!item || [attribute(item,@"AXEnabled") isEqual:@NO]) return failure(@"menu_item_disabled");
    if (!unlocked() || ![lookup(request[@"window"]) isEqual:request[@"expected"]])
        return failure(@"window_changed");
    return axResponse(AXUIElementPerformAction((__bridge AXUIElementRef)item,kAXPressAction));
}
