// Background-only unless the operator test explicitly requests activation.
// No global input, user files or clipboard.
#import <AppKit/AppKit.h>
#import <libproc.h>
#import <unistd.h>

static NSWindow *window;
static NSTextField *titleField, *bodyField;
static BOOL operatorInput;

@interface TestDocument : NSObject <NSTextFieldDelegate>
@end

@implementation TestDocument
- (void)controlTextDidChange:(NSNotification *)note {
    if (operatorInput && note.object == titleField && NSApp.active &&
        [titleField.currentEditor.string isEqual:@"十二月销售简报"]) {
        window.title = [@"Morphz 月报验收 · " stringByAppendingString:titleField.currentEditor.string];
        puts("typed title");
        fflush(stdout);
    }
}
- (void)save:(id)sender {
    [window makeFirstResponder:nil];
    NSString *text = [NSString stringWithFormat:@"%@\n%@\n", titleField.stringValue, bodyField.stringValue];
    BOOL ok = [text writeToFile:@"preview.txt" atomically:YES encoding:NSUTF8StringEncoding error:nil];
    puts(ok ? "saved" : "write failed");
    fflush(stdout);
}
@end

static TestDocument *document;
static NSTextField *field(NSString *name, NSString *initial, int y) {
    NSTextField *label = [NSTextField labelWithString:name];
    label.frame = NSMakeRect(14,y,90,25);
    [window.contentView addSubview:label];
    NSTextField *control = [NSTextField textFieldWithString:initial];
    control.frame = NSMakeRect(100,y,315,32);
    control.accessibilityLabel = name;
    control.identifier = name;
    [window.contentView addSubview:control];
    return control;
}

static void boot(void) {
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(40,80,456,172)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    window.title = @"Morphz 月报验收";
    titleField = field(@"标题", @"待确认", 120);
    bodyField = field(@"正文", @"空白", 72);
    document = [TestDocument new];
    titleField.delegate = document;
    if (operatorInput) {
        NSMenu *menu = [NSMenu new];
        NSMenuItem *edit = [menu addItemWithTitle:@"编辑" action:nil keyEquivalent:@""];
        edit.submenu = [[NSMenu alloc] initWithTitle:@"编辑"];
        [edit.submenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
        NSApp.mainMenu = menu;
    }
    NSButton *save = [NSButton buttonWithTitle:@"保存文稿" target:document action:@selector(save:)];
    save.frame = NSMakeRect(325,22,100,38);
    [window.contentView addSubview:save];
    [window orderBack:nil];
    [window display];

    struct proc_bsdinfo info = {};
    if (proc_pidinfo(getpid(), PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) exit(1);
    printf("%td-%d-%llu-%llu\n", window.windowNumber, getpid(),
           (unsigned long long)info.pbi_start_tvsec, (unsigned long long)info.pbi_start_tvusec);
    fflush(stdout);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        char buf[24];
        while (fgets(buf, sizeof(buf), stdin)) {
            BOOL edit = !strcmp(buf, "edit\n");
            dispatch_async(dispatch_get_main_queue(), ^{
                if (edit && !operatorInput) titleField.stringValue = @"十二月销售简报";
                printf("state/%d/%d/%d\n", [bodyField.stringValue isEqual:@"12 月销售额为 126"],
                       [titleField.stringValue isEqual:@"十二月销售简报"], [NSApp isActive]);
                fflush(stdout);
            });
        }
        exit(0);
    });
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        operatorInput = argc==2 && !strcmp(argv[1],"--operator-input");
        [NSApp setActivationPolicy:operatorInput ? NSApplicationActivationPolicyAccessory : NSApplicationActivationPolicyProhibited];
        dispatch_async(dispatch_get_main_queue(), ^{ boot(); });
        [NSApp run];
        return 0;
    }
}
