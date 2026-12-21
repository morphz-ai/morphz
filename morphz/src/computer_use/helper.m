// Standalone TCC identity. Authenticate the local Runtime or Edge before
// processing commands. Task permissions stay with the execution node.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Security/Security.h>
#import <libproc.h>
#import <signal.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>
#import <stdatomic.h>

#import "mac_trust.h"
#import "mac_upgrade.h"

extern char *morphz_computer_call(const char *);
extern void morphz_computer_free(char *);
extern int morphz_check_window_feed(void);
extern NSArray *morphz_control_summary(void);
extern void morphz_stop_window_feeds(NSString *);
extern void morphz_drain_window_feeds(void);
extern void morphz_set_idle_exit_callback(void (*)(void));
extern void morphz_update_indicators(NSArray *entries);
extern void morphz_control_toggle(NSString *key,NSString *revision);
static NSString *const product = @"Morphz Computer Use";

static atomic_bool stopping;
static void stopHelper(void) {
    if (atomic_exchange(&stopping,true)) return;
    morphz_stop_window_feeds(nil);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
        morphz_drain_window_feeds();
        exit(0);
    });
}

static void installSignalHandlers(void) {
    static dispatch_source_t termSource;
    static dispatch_source_t intSource;
    static dispatch_once_t once;
    dispatch_once(&once,^{
        signal(SIGTERM,SIG_IGN);
        signal(SIGINT,SIG_IGN);
        termSource=dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL,SIGTERM,0,dispatch_get_main_queue());
        dispatch_source_set_event_handler(termSource,^{ stopHelper(); });
        dispatch_resume(termSource);
        intSource=dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL,SIGINT,0,dispatch_get_main_queue());
        dispatch_source_set_event_handler(intSource,^{ stopHelper(); });
        dispatch_resume(intSource);
    });
}

static void permissions(void) {
    NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES};
    AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
    if (!CGPreflightScreenCaptureAccess()) CGRequestScreenCaptureAccess();
}

// The only pre-authentication request permitted is the non-sensitive
// status handshake. Even a rejected connection never sends a pending input.
static void serve(int fd,NSString *peerPath,NSString *denial) {
    // A disconnect while writing the last frame must also drain capture.
    int on=1;
    setsockopt(fd,SOL_SOCKET,SO_NOSIGPIPE,&on,sizeof(on));
    FILE *input=fdopen(fd,"r");
    FILE *output=fdopen(dup(fd),"w");
    if (!input || !output) exit(1);
    char line[131072];
    BOOL first=YES;
    while (fgets(line,sizeof(line),input) && strchr(line,'\n')) {
        @autoreleasepool {
            if (first) {
                NSData *bytes=[NSData dataWithBytes:line length:strlen(line)];
                id hello=[NSJSONSerialization JSONObjectWithData:bytes options:0 error:NULL];
                if (![hello isEqual:@{@"action":@"status"}]) break;
                first=NO;
            }
            if (denial || peerRevoked(NSUserDefaults.standardUserDefaults,peerPath)) {
                fprintf(output,"{\"error\":\"%s\"}\n",denial.UTF8String ?: "peer_revoked");
                fflush(output);
                break;
            }
            if (atomic_load(&stopping)) break;
            char *reply=morphz_computer_call(line);
            int written=fprintf(output,"%s\n",reply ?: "{\"error\":\"outcome_unknown\"}");
            morphz_computer_free(reply);
            if (written<0 || fflush(output)) break;
        }
    }
    if (!denial) stopHelper();
}

@interface Menu:NSObject <NSMenuDelegate,NSApplicationDelegate>
@property(strong) NSStatusItem *item;
@property(copy) NSString *peerPath;
@end
@implementation Menu
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    stopHelper();
    return NSTerminateLater;
}
- (void)stop:(id)sender { stopHelper(); }
- (void)forget:(id)sender {
    forgetPeer(NSUserDefaults.standardUserDefaults,self.peerPath);
    stopHelper();
}
- (void)restore:(id)sender {
    // This action is only present when a person opens the standalone app.
    NSOpenPanel *panel=NSOpenPanel.openPanel;
    panel.message=@"选择曾撤销连接的 Morphz 应用或执行程序。恢复后仍会核验程序签名。";
    panel.prompt=@"恢复连接";
    panel.treatsFilePackagesAsDirectories=NO;
    panel.showsHiddenFiles=YES;
    if ([panel runModal]!=NSModalResponseOK) return;
    NSString *path=panel.URL.path.stringByResolvingSymlinksInPath;
    if ([path.pathExtension isEqual:@"app"]) {
        path=[path stringByAppendingPathComponent:@"Contents/Resources/bin/morphz"].stringByResolvingSymlinksInPath;
    }
    NSUserDefaults *defaults=NSUserDefaults.standardUserDefaults;
    if (peerRevoked(defaults,path)) restorePeer(defaults,path);
    else NSBeep();
}
- (void)configure:(id)sender { permissions(); }
- (void)toggleWindow:(NSMenuItem *)sender {
    NSDictionary *entry=sender.representedObject;
    morphz_control_toggle(entry[@"window"],entry[@"revision"]);
    morphz_stop_window_feeds(entry[@"window"]);
}
- (void)refresh:(NSNotification *)notification {
    NSArray *entries=morphz_control_summary();
    if (self.peerPath.length) morphz_update_indicators(entries);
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
    if (self.peerPath) [menu addItemWithTitle:@"断开并撤销此执行程序的授权" action:@selector(forget:) keyEquivalent:@""].target=self;
    else [menu addItemWithTitle:@"恢复已撤销的程序连接…" action:@selector(restore:) keyEquivalent:@""].target=self;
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
        // Hold the lock until process exit, including setup and peer validation.
        if (MZLockHelper(NSBundle.mainBundle.bundlePath,LOCK_SH)<0) return 1;
        [NSApplication sharedApplication];
        if (argc==2 && !strcmp(argv[1],"--check-stream")) return morphz_check_window_feed();
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        if (argc>=2 && !strcmp(argv[1],"--check")) {
            char *reply=morphz_computer_call("{\"action\":\"status\"}");
            puts(reply ?: "{}"); morphz_computer_free(reply); return 0;
        }
        static Menu *menu;
        installSignalHandlers();
        menu=[Menu new];
        NSApp.delegate=menu;
        if (argc>=3 && !strcmp(argv[1],"--connect")) {
            int fd=socket(AF_UNIX,SOCK_STREAM,0);
            struct sockaddr_un addr={.sun_family=AF_UNIX};
            if (fd<0 || strlcpy(addr.sun_path,argv[2],sizeof(addr.sun_path))>=sizeof(addr.sun_path)
                || connect(fd,(struct sockaddr *)&addr,sizeof(addr))) return 1;
            NSDictionary *client=MZSocketIdentity(fd);
            NSString *denial=peerDenial(NSUserDefaults.standardUserDefaults,MZSelfIdentity(),client);
            NSString *path=client[@"path"];
            if (denial) {
                struct timeval limit={.tv_sec=3};
                setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&limit,sizeof(limit));
                serve(fd,nil,denial);
                return 1;
            }
            morphz_set_idle_exit_callback(stopHelper);
            menu.peerPath=path;
            [menu start];
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ serve(fd,path,nil); });
        } else {
            [menu start];
            permissions();
            // Setup is transient. Only an active connection owns a stop menu.
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,15*NSEC_PER_SEC),dispatch_get_main_queue(),^{
                if (!NSApp.modalWindow) exit(0);
            });
        }
        [NSApp run];
    }
    return 0;
}
