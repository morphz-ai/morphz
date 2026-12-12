// Standalone, long-lived TCC identity. No network listener, dynamic code,
// AppleScript, or arbitrary command execution. A peer must be verified and
// approved locally before the first operation, even in full-access mode.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#import <libproc.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

extern char *morphz_computer_call(const char *);
extern void morphz_computer_free(char *);
static NSString *const product = @"Morphz Computer Use";

static void permissions(void) {
    NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES};
    AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
    if (!CGPreflightScreenCaptureAccess()) CGRequestScreenCaptureAccess();
}

static BOOL approvePeer(int socketFD) {
    pid_t pid = 0;
    socklen_t size = sizeof(pid);
    uid_t user;
    gid_t group;
    if (getpeereid(socketFD,&user,&group) || user != getuid() ||
        getsockopt(socketFD,SOL_LOCAL,LOCAL_PEERPID,&pid,&size) || pid<=1) return NO;
    char buffer[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid,buffer,sizeof(buffer)) <= 0) return NO;
    NSString *path = [NSString stringWithUTF8String:buffer];
    if (![path.lastPathComponent hasPrefix:@"morphz"]) return NO;
    SecCodeRef code=NULL;
    SecStaticCodeRef binary=NULL;
    CFDictionaryRef info=NULL;
    NSDictionary *attributes=@{(__bridge NSString *)kSecGuestAttributePid:@(pid)};
    if (SecCodeCopyGuestWithAttributes(NULL,(__bridge CFDictionaryRef)attributes,kSecCSDefaultFlags,&code)!=0) return NO;
    BOOL valid = SecCodeCheckValidity(code,kSecCSDefaultFlags,NULL)==0 &&
        SecCodeCopyStaticCode(code,kSecCSDefaultFlags,&binary)==0 &&
        SecCodeCopySigningInformation(binary,kSecCSSigningInformation,&info)==0;
    if (binary) CFRelease(binary);
    CFRelease(code);
    if (!valid) return NO;
    NSDictionary *identity=CFBridgingRelease(info);
    NSData *hash=identity[(__bridge NSString *)kSecCodeInfoUnique];
    if (!hash.length) return NO;
    NSString *pin = [NSString stringWithFormat:@"%@:%@",path,[hash base64EncodedStringWithOptions:0]];
    NSUserDefaults *defaults=NSUserDefaults.standardUserDefaults;
    if ([[defaults stringForKey:@"approvedRuntime"] isEqual:pin]) return YES;
    NSAlert *alert=[NSAlert new];
    alert.messageText=@"允许这个 Morphz 执行节点连接吗？";
    alert.informativeText=[NSString stringWithFormat:@"此程序将能请求窗口取景和输入。请核对程序路径。你可以在菜单栏停止控制。\n\n%@",path];
    [alert addButtonWithTitle:@"允许连接"];
    [alert addButtonWithTitle:@"取消"];
    if ([alert runModal]!=NSAlertFirstButtonReturn) return NO;
    [defaults setObject:pin forKey:@"approvedRuntime"];
    return YES;
}

static void serve(int fd) {
    FILE *input=fdopen(fd,"r");
    FILE *output=fdopen(dup(fd),"w");
    if (!input || !output) exit(1);
    char line[131072];
    while (fgets(line,sizeof(line),input) && strchr(line,'\n')) {
        @autoreleasepool {
            char *reply=morphz_computer_call(line);
            int written=fprintf(output,"%s\n",reply ?: "{\"error\":\"outcome_unknown\"}");
            morphz_computer_free(reply);
            if (written<0 || fflush(output)) break;
        }
    }
    exit(0);
}

@interface Menu:NSObject
@property(strong) NSStatusItem *item;
@end
@implementation Menu
- (void)stop:(id)sender { exit(0); }
- (void)forget:(id)sender {
    [NSUserDefaults.standardUserDefaults removeObjectForKey:@"approvedRuntime"];
    [NSUserDefaults.standardUserDefaults synchronize];
    exit(0);
}
- (void)configure:(id)sender { permissions(); }
- (void)start {
    self.item=[NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    self.item.button.image=[NSImage imageWithSystemSymbolName:@"display.and.arrow.down" accessibilityDescription:product];
    self.item.button.toolTip=product;
    NSMenu *menu=[[NSMenu alloc] initWithTitle:product];
    [menu addItemWithTitle:product action:NULL keyEquivalent:@""];
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItemWithTitle:@"检查系统权限" action:@selector(configure:) keyEquivalent:@""].target=self;
    [menu addItemWithTitle:@"断开并移除授权的执行节点" action:@selector(forget:) keyEquivalent:@""].target=self;
    [menu addItemWithTitle:@"停止控制并退出" action:@selector(stop:) keyEquivalent:@""].target=self;
    self.item.menu=menu;
}
@end

int main(int argc,const char **argv) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        if (argc>=2 && !strcmp(argv[1],"--check")) {
            char *reply=morphz_computer_call("{\"action\":\"status\"}");
            puts(reply ?: "{}"); morphz_computer_free(reply); return 0;
        }
        static Menu *menu;
        menu=[Menu new]; [menu start];
        if (argc>=3 && !strcmp(argv[1],"--connect")) {
            int fd=socket(AF_UNIX,SOCK_STREAM,0);
            struct sockaddr_un addr={.sun_family=AF_UNIX};
            if (fd<0 || strlcpy(addr.sun_path,argv[2],sizeof(addr.sun_path))>=sizeof(addr.sun_path)
                || connect(fd,(struct sockaddr *)&addr,sizeof(addr)) || !approvePeer(fd)) return 1;
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ serve(fd); });
        } else {
            permissions();
            // Setup is transient. Only an active connection owns a stop menu.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,15*NSEC_PER_SEC),dispatch_get_main_queue(),^{exit(0);});
        }
        [NSApp run];
    }
    return 0;
}
