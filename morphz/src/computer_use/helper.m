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

#import "mac_trust.h"
#import "mac_upgrade.h"

extern char *morphz_computer_call(const char *);
extern void morphz_computer_free(char *);
extern int morphz_check_window_feed(void);
extern NSArray *morphz_control_summary(void);
extern void morphz_control_toggle(NSString *key,NSString *revision);
static NSString *const product = @"Morphz Computer Use";

static void permissions(void) {
    NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES};
    AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
    if (!CGPreflightScreenCaptureAccess()) CGRequestScreenCaptureAccess();
}

// Only a validated Apple-issued signing identity gets update continuity.
// Ad-hoc or unrecognized signatures always require an exact code hash.
static NSString *signingIdentity(SecCodeRef code,SecStaticCodeRef binary,NSDictionary *info) {
    NSString *team=info[(__bridge NSString *)kSecCodeInfoTeamIdentifier];
    NSString *identifier=info[(__bridge NSString *)kSecCodeInfoIdentifier];
    if (!team.length || !identifier.length) return nil;
    SecRequirementRef apple=NULL;
    if (SecRequirementCreateWithString(CFSTR("anchor apple generic"),kSecCSDefaultFlags,&apple)!=errSecSuccess)
        return nil;
    BOOL valid=SecCodeCheckValidity(code,kSecCSDefaultFlags,apple)==errSecSuccess;
    CFRelease(apple);
    if (!valid) return nil;
    SecRequirementRef dr=NULL;
    if (SecCodeCopyDesignatedRequirement(binary,kSecCSDefaultFlags,&dr)!=errSecSuccess)
        return nil;
    CFDataRef data=NULL;
    OSStatus status=SecRequirementCopyData(dr,kSecCSDefaultFlags,&data);
    CFRelease(dr);
    if (status!=errSecSuccess) return nil;
    return [NSString stringWithFormat:@"%@:%@:%@",team,identifier,
            [CFBridgingRelease(data) base64EncodedStringWithOptions:0]];
}

static BOOL approvePeer(int socketFD,NSString **approvedPath) {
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
    NSDictionary *identity=CFBridgingRelease(info);
    NSString *signer=valid ? signingIdentity(code,binary,identity) : nil;
    if (binary) CFRelease(binary);
    CFRelease(code);
    if (!valid) return NO;
    NSData *hash=identity[(__bridge NSString *)kSecCodeInfoUnique];
    if (!hash.length) return NO;
    BOOL approved=authorizePeer(NSUserDefaults.standardUserDefaults,path,
            [hash base64EncodedStringWithOptions:0],signer,^BOOL{
        NSAlert *alert=[NSAlert new];
        alert.messageText=@"允许这个 Morphz 执行节点连接吗？";
        NSString *scope=signer.length ?
            @"此位置由同一开发团队签名、身份一致的更新会沿用授权。" :
            @"此位置的同一版本可直接重连。更换程序后需要重新确认。";
        alert.informativeText=[NSString stringWithFormat:@"连接后可请求查看和操作窗口。%@可从菜单栏撤销。\n\n%@",scope,path];
        [alert addButtonWithTitle:@"允许连接"];
        [alert addButtonWithTitle:@"取消"];
        return [alert runModal]==NSAlertFirstButtonReturn;
    });
    if (approved) *approvedPath=path;
    return approved;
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

@interface Menu:NSObject <NSMenuDelegate>
@property(strong) NSStatusItem *item;
@property(copy) NSString *peerPath;
@end
@implementation Menu
- (void)stop:(id)sender { exit(0); }
- (void)forget:(id)sender {
    forgetPeer(NSUserDefaults.standardUserDefaults,self.peerPath);
    [NSUserDefaults.standardUserDefaults synchronize];
    exit(0);
}
- (void)configure:(id)sender { permissions(); }
- (void)toggleWindow:(NSMenuItem *)sender {
    NSDictionary *entry=sender.representedObject;
    morphz_control_toggle(entry[@"window"],entry[@"revision"]);
}
- (void)refresh:(NSNotification *)notification {
    NSArray *entries=morphz_control_summary();
    NSMutableOrderedSet *states=[NSMutableOrderedSet new];
    for (NSDictionary *item in entries) [states addObject:item[@"mode"]];
    NSString *symbol=@"display.and.arrow.down", *label=@"";
    if ([states containsObject:@"human"]) {symbol=@"person.crop.rectangle"; label=@"远程";}
    else if ([states containsObject:@"agent"]) {symbol=@"cursorarrow.rays"; label=@"Agent";}
    else if ([states containsObject:@"local"]) {symbol=@"hand.raised"; label=@"本机";}
    else if (entries.count) {symbol=@"pause.circle"; label=@"暂停";}
    if (entries.count>1) label=[NSString stringWithFormat:@"%@ · %lu",label,(unsigned long)entries.count];
    self.item.button.image=[NSImage imageWithSystemSymbolName:symbol accessibilityDescription:product];
    self.item.button.imagePosition=label.length?NSImageLeading:NSImageOnly;
    self.item.button.title=label;
    self.item.button.toolTip=label.length?[NSString stringWithFormat:@"%@ · %@",product,label]:product;
}
- (void)menuNeedsUpdate:(NSMenu *)menu {
    [menu removeAllItems];
    [menu addItemWithTitle:product action:NULL keyEquivalent:@""];
    NSDictionary *captions=@{@"human":@"远程用户控制中", @"agent":@"Agent 控制中",
                             @"paused":@"已暂停", @"local":@"本机操作中"};
    for (NSDictionary *entry in morphz_control_summary()) {
        NSString *mode=entry[@"mode"], *name=entry[@"label"];
        if (name.length>52) name=[[name substringWithRange:[name rangeOfComposedCharacterSequencesForRange:
            NSMakeRange(0,51)]] stringByAppendingString:@"…"];
        [menu addItem:[NSMenuItem separatorItem]];
        [menu addItemWithTitle:[NSString stringWithFormat:@"%@ · %@",captions[mode],name] action:NULL keyEquivalent:@""];
        NSMenuItem *toggle=[menu addItemWithTitle:[mode isEqual:@"local"]?@"结束本机操作":@"在这台 Mac 上接管"
             action:@selector(toggleWindow:) keyEquivalent:@""];
        toggle.target=self;
        toggle.representedObject=entry;
    }
    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItemWithTitle:@"检查系统权限" action:@selector(configure:) keyEquivalent:@""].target=self;
    if (self.peerPath) [menu addItemWithTitle:@"断开并撤销此执行节点的授权" action:@selector(forget:) keyEquivalent:@""].target=self;
    [menu addItemWithTitle:@"停止控制并退出" action:@selector(stop:) keyEquivalent:@""].target=self;
}
- (void)start {
    self.item=[NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    [self refresh:nil];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(refresh:) name:@"MorphzControlChanged" object:nil];
    NSMenu *menu=[[NSMenu alloc] initWithTitle:product];
    menu.delegate=self;
    self.item.menu=menu;
}
@end

int main(int argc,const char **argv) {
    @autoreleasepool {
        if (argc==2 && !strcmp(argv[1],"--install-update")) return MZInstallUpdate();
        // Hold the lock until process exit, including setup and connection prompts.
        if (MZLockHelper(NSBundle.mainBundle.bundlePath,LOCK_SH)<0) return 1;
        [NSApplication sharedApplication];
        if (argc==2 && !strcmp(argv[1],"--check-stream")) return morphz_check_window_feed();
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        if (argc>=2 && !strcmp(argv[1],"--check")) {
            char *reply=morphz_computer_call("{\"action\":\"status\"}");
            puts(reply ?: "{}"); morphz_computer_free(reply); return 0;
        }
        static Menu *menu;
        menu=[Menu new];
        if (argc>=3 && !strcmp(argv[1],"--connect")) {
            NSString *approvedPath=nil;
            int fd=socket(AF_UNIX,SOCK_STREAM,0);
            struct sockaddr_un addr={.sun_family=AF_UNIX};
            if (fd<0 || strlcpy(addr.sun_path,argv[2],sizeof(addr.sun_path))>=sizeof(addr.sun_path)
                || connect(fd,(struct sockaddr *)&addr,sizeof(addr)) || !approvePeer(fd,&approvedPath)) return 1;
            menu.peerPath=approvedPath;
            [menu start];
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ serve(fd); });
        } else {
            [menu start];
            permissions();
            // Setup is transient. Only an active connection owns a stop menu.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,15*NSEC_PER_SEC),dispatch_get_main_queue(),^{exit(0);});
        }
        [NSApp run];
    }
    return 0;
}
