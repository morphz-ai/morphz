// A real atomic exchange in a disposable directory. No application startup,
// keychain, GUI, system permissions or actual installation paths.
#import "../mac_upgrade.h"
#import <assert.h>
#import <sys/wait.h>

static NSString *binary(NSString *app) { return [app stringByAppendingPathComponent:MZBinary]; }
static NSString *fixture(NSString *dir,NSString *folder,NSString *file) {
    NSString *app=[[dir stringByAppendingPathComponent:folder] stringByAppendingPathComponent:MZHelperName];
    NSFileManager *fm=NSFileManager.defaultManager;
    assert([fm createDirectoryAtPath:binary(app).stringByDeletingLastPathComponent withIntermediateDirectories:YES
                          attributes:nil error:nil]);
    assert([fm copyItemAtPath:file toPath:binary(app) error:nil]);
    return app;
}
static BOOL same(NSString *app,NSString *file) {
    return [NSFileManager.defaultManager contentsEqualAtPath:binary(app) andPath:file];
}
// Stand in for a verified signing pair to exercise the exchange transaction
// on CI runners without a private signing identity.
static BOOL matches(NSString *a,NSString *b) { return same(a,@"/bin/sleep") && same(b,@"/bin/echo"); }
static int checks;
static BOOL failAfterSwap(NSString *a,NSString *b) { return ++checks==1 && matches(a,b); }

int main(int argc,char **argv) {
    @autoreleasepool {
        assert(argc==2);
        assert(MZInstallUpdate()==1); // never operate outside private staging
        NSString *dir=[NSString stringWithUTF8String:argv[1]];
        NSString *installed=fixture(dir,@"installed",@"/bin/sleep");
        NSString *candidate=fixture(dir,@"staged",@"/bin/echo");
        assert(!MZUpgradeAllowed(installed,candidate));
        assert(MZIdle(installed));
        int lease=MZLockHelper(installed,LOCK_SH);
        assert(lease>=0);
        assert(MZExchange(installed,candidate,matches)==1);
        close(lease);
        // An older, already running process without a lock must also be left alone.
        NSTask *active=[NSTask new];
        active.executableURL=[NSURL fileURLWithPath:binary(installed)];
        active.arguments=@[@"5"];
        assert([active launchAndReturnError:nil]);
        assert(!MZIdle(installed));
        assert(MZExchange(installed,candidate,matches)==1);
        [active terminate]; [active waitUntilExit];
        assert(matches(installed,candidate));
        assert(MZExchange(installed,candidate,failAfterSwap)==1 && checks==2);
        assert(matches(installed,candidate));
        assert(MZExchange(installed,candidate,matches)==0);
        assert(matches(candidate,installed));
        puts("macOS helper: busy, legacy process, rollback and atomic exchange passed");
    }
}
