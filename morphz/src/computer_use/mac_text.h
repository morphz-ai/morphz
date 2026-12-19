// Window-scoped Accessibility operations. Never fetch AXValue to page through
// a document and never fall back to the global clipboard, keystrokes or focus.
static BOOL textRole(NSString *role) {
    return [role isEqual:@"AXTextArea"] || [role isEqual:@"AXTextField"]
        || [role isEqual:@"AXSearchField"] || [role isEqual:@"AXStaticText"]
        || [role isEqual:@"AXComboBox"];
}

static NSNumber *textLength(id element) {
    id n=attribute(element,@"AXNumberOfCharacters");
    if (![n isKindOfClass:NSNumber.class] || [n longLongValue]<0 || [n unsignedLongLongValue]>UINT32_MAX)
        return nil;
    return n;
}

static BOOL supportsRangeEdit(id element) {
    AXUIElementRef el=(__bridge AXUIElementRef)element;
    Boolean selection=false, text=false;
    return AXUIElementIsAttributeSettable(el,kAXSelectedTextRangeAttribute,&selection)==kAXErrorSuccess
        && selection && AXUIElementIsAttributeSettable(el,kAXSelectedTextAttribute,&text)==kAXErrorSuccess && text;
}

// Only an insertion affordance for the human viewer. Never read field text
// or infer editability from mere focus (buttons and read-only views focus too).
static BOOL textInputFocused(id focused,id root) {
    if (!focused || !belongs(focused,root) || secure(focused)) return NO;
    NSString *role=attribute(focused,@"AXRole");
    if (![role isEqual:@"AXTextField"] && ![role isEqual:@"AXTextArea"] &&
        ![role isEqual:@"AXComboBox"] && ![role isEqual:@"AXSearchField"]) return NO;
    if ([attribute(focused,@"AXEnabled") isEqual:@NO] ||
        [attribute(focused,@"AXEditable") isEqual:@NO]) return NO;
    return canWrite(focused) || supportsRangeEdit(focused);
}

static NSString *textRange(id element, NSUInteger start, NSUInteger length) {
    if (!length) return @"";
    CFRange range=CFRangeMake(start,length);
    AXValueRef arg=AXValueCreate(kAXValueCFRangeType,&range);
    if (!arg) return nil;
    CFTypeRef raw=NULL;
    AXError err=AXUIElementCopyParameterizedAttributeValue((__bridge AXUIElementRef)element,
        kAXStringForRangeParameterizedAttribute,arg,&raw);
    CFRelease(arg);
    id value=CFBridgingRelease(raw);
    if (err!=kAXErrorSuccess || ![value isKindOfClass:NSString.class] ||
        [value length]!=length) return nil;
    return value;
}

typedef NSString * (^ReadRange)(NSUInteger,NSUInteger);

static NSDictionary *textPage(NSUInteger total,NSUInteger start,NSUInteger limit,ReadRange read) {
    if (start>total || limit<2 || limit>2048) return failure(@"invalid_text_range");
    NSUInteger count=MIN(total-start,limit);
    // At most one UTF-16 unit on either side to distinguish a split
    // surrogate from a valid page boundary.
    NSUInteger left=start ? start-1 : 0;
    NSUInteger right=MIN(total,start+count+1);
    NSString *s=read(left,right-left);
    if (!s || s.length!=right-left) return failure(@"text_range_unavailable_observe_again");
    NSUInteger pos=start-left;
    if (count && CFStringIsSurrogateLowCharacter([s characterAtIndex:pos]))
        return failure(@"invalid_text_range");
    if (count && CFStringIsSurrogateHighCharacter([s characterAtIndex:pos+count-1])) count--;
    if (count==0 && start<total) return failure(@"invalid_text_range");
    NSMutableDictionary *page=[@{@"offset":@(start),@"total":@(total),
        @"text":[s substringWithRange:NSMakeRange(pos,count)],@"has_more":@(start+count<total)} mutableCopy];
    if (start+count<total) page[@"next"]=@(start+count);
    return page;
}

static BOOL exactText(NSUInteger total,NSUInteger offset,NSString *expected,ReadRange read) {
    if (!expected.length || expected.length>2048 || offset>total || expected.length>total-offset) return NO;
    NSString *found=read(offset,expected.length);
    return found && [found isEqualToString:expected];
}

static BOOL hasSelection(id el,CFRange range) {
    id raw=attribute(el,@"AXSelectedTextRange");
    CFRange selection;
    return raw && CFGetTypeID((__bridge CFTypeRef)raw)==AXValueGetTypeID()
        && AXValueGetValue((__bridge AXValueRef)raw,kAXValueCFRangeType,&selection)
        && selection.location==range.location && selection.length==range.length;
}

static NSDictionary *editRange(NSDictionary *request,id element,NSUInteger total,BOOL (^stillValid)(void)) {
    NSString *old=request[@"old_text"], *text=request[@"text"];
    NSUInteger offset=[request[@"offset"] unsignedIntegerValue];
    if (!supportsRangeEdit(element) || ![text isKindOfClass:NSString.class])
        return failure(@"range_edit_unavailable");
    ReadRange read=^NSString *(NSUInteger begin,NSUInteger length){return textRange(element,begin,length);};
    if (!exactText(total,offset,old,read) || !stillValid()) return failure(@"text_changed_observe_again");
    CFRange selection=CFRangeMake(offset,old.length);
    AXValueRef value=AXValueCreate(kAXValueCFRangeType,&selection);
    if (!value) return failure(@"invalid_text_range");
    AXUIElementRef el=(__bridge AXUIElementRef)element;
    AXError err=AXUIElementSetAttributeValue(el,kAXSelectedTextRangeAttribute,value);
    CFRelease(value);
    if (err!=kAXErrorSuccess) return axResponse(err);
    // Selection is not a transaction. Recheck the text, window and selection
    // after the application has processed it. Never resend a failed write.
    if (!exactText(total,offset,old,read) || !stillValid() || !hasSelection(element,selection))
        return failure(@"selection_changed_observe_again");
    err=AXUIElementSetAttributeValue(el,kAXSelectedTextAttribute,(__bridge CFStringRef)text);
    if (err!=kAXErrorSuccess) return axResponse(err);
    return delivered();
}

static NSDictionary *elementAction(NSDictionary *request,NSDictionary *win,id root) {
    NSString *path=request[@"element"], *action=request[@"action"];
    id el=resolvePath(root,path);
    if (!el || secure(el) || !belongs(el,root) ||
        ![describeElement(el,path) isEqual:request[@"expected_element"]]) return failure(@"element_changed");
    BOOL (^valid)(void)=^BOOL{
        if (!unlocked() || !AXIsProcessTrusted() || !CGPreflightScreenCaptureAccess() ||
            ![lookup(win[@"window"]) isEqual:win] || ![resolvePath(root,path) isEqual:el]
            || secure(el) || !belongs(el,root)) return NO;
        NSNumber *expected=request[@"expected_element"][@"text_length"];
        return !expected || [expected isEqual:textLength(el)];
    };
    if (!valid()) return failure(@"element_changed");
    AXUIElementRef target=(__bridge AXUIElementRef)el;
    if ([action isEqual:@"read_text"] || [action isEqual:@"replace_text"]) {
        NSNumber *n=request[@"expected_element"][@"text_length"];
        if (!n || !textRole(attribute(el,@"AXRole"))) return failure(@"text_range_unavailable");
        if ([action isEqual:@"read_text"]) {
            NSDictionary *page=textPage(n.unsignedIntegerValue,[request[@"offset"] unsignedIntegerValue],
                [request[@"limit"] unsignedIntegerValue],^NSString *(NSUInteger start,NSUInteger length){
                    return textRange(el,start,length);
                });
            return valid() ? page : failure(@"text_changed_observe_again");
        }
        if ([attribute(el,@"AXEnabled") isEqual:@NO]) return failure(@"element_disabled");
        return editRange(request,el,n.unsignedIntegerValue,valid);
    }
    if ([attribute(el,@"AXEnabled") isEqual:@NO]) return failure(@"element_disabled");
    if ([action isEqual:@"press"]) return axResponse(AXUIElementPerformAction(target,kAXPressAction));
    if ([action isEqual:@"show_menu"]) return axResponse(AXUIElementPerformAction(target,kAXShowMenuAction));
    if (!canWrite(el)) return failure(@"element_read_only");
    id value=request[@"text"];
    if ([action isEqual:@"set_scroll"]) {
        value=request[@"position"];
        if (![attribute(el,@"AXRole") isEqual:@"AXScrollBar"] || ![value isKindOfClass:NSNumber.class]
            || [value doubleValue]<0 || [value doubleValue]>1) return failure(@"invalid_scroll_position");
    } else if (![action isEqual:@"set_value"] || ![value isKindOfClass:NSString.class])
        return failure(@"invalid_element_action");
    return axResponse(AXUIElementSetAttributeValue(target,kAXValueAttribute,(__bridge CFTypeRef)value));
}
