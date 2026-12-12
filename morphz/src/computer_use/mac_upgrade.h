// Invoked directly by the verified archive installer, before AppKit or TCC.
// Only the per-user standalone app can be exchanged with a private staged copy.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <libproc.h>
#import <sys/file.h>
#import <sys/stat.h>
#import <unistd.h>

static NSString *const MZHelperName=@"Morphz Computer Use.app";
static NSString *const MZBinary=@"Contents/MacOS/MorphzComputer";

static SecStaticCodeRef MZStaticCode(NSString *path) {
    SecStaticCodeRef code=NULL;
    NSURL *url=[NSURL fileURLWithPath:path isDirectory:YES];
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)!=errSecSuccess) return NULL;
    return code;
}

// Each app must satisfy the other's designated requirement. A permissive
// custom requirement or an ad-hoc signature does not prove common origin.
static NSDictionary *MZCheckPeer(SecStaticCodeRef code,SecStaticCodeRef other) {
    SecRequirementRef requirement=NULL;
    if (SecCodeCopyDesignatedRequirement(other,kSecCSDefaultFlags,&requirement)!=errSecSuccess) return nil;
    OSStatus valid=SecStaticCodeCheckValidity(code,kSecCSStrictValidate|kSecCSCheckAllArchitectures,requirement);
    CFRelease(requirement);
    CFDictionaryRef raw=NULL;
    if (valid!=errSecSuccess || SecCodeCopySigningInformation(code,kSecCSSigningInformation,&raw)!=errSecSuccess)
        return nil;
    NSDictionary *info=CFBridgingRelease(raw);
    NSArray *certs=info[(__bridge NSString *)kSecCodeInfoCertificates];
    NSDictionary *plist=info[(__bridge NSString *)kSecCodeInfoPList];
    if (![info[(__bridge NSString *)kSecCodeInfoIdentifier] isEqual:@"ai.morphz.computer-use"] ||
        ![plist[@"CFBundleIdentifier"] isEqual:@"ai.morphz.computer-use"] ||
        ![plist[@"CFBundleExecutable"] isEqual:@"MorphzComputer"] || !certs.count) return nil;
    return @{@"leaf":certs.firstObject,@"build":plist[@"CFBundleVersion"]?:@""};
}

static BOOL MZUpgradeAllowed(NSString *installed,NSString *candidate) {
    SecStaticCodeRef old=MZStaticCode(installed), next=MZStaticCode(candidate);
    BOOL accepted=NO;
    if (old && next) {
        NSDictionary *a=MZCheckPeer(old,next), *b=MZCheckPeer(next,old);
        accepted=[a[@"leaf"] isEqual:b[@"leaf"]] && [a[@"build"] integerValue]>0 &&
                 [b[@"build"] integerValue]>[a[@"build"] integerValue];
    }
    if (old) CFRelease(old);
    if (next) CFRelease(next);
    return accepted;
}

// Legacy helpers do not hold an advisory lock. Check the original executable
// before and after exchange, including launches which raced the installer.
static BOOL MZIdle(NSString *app) {
    const char *path=[app stringByAppendingPathComponent:MZBinary].fileSystemRepresentation;
    // Executable mappings do not necessarily hold an open file descriptor.
    // proc_listpidspath alone misses such running copies.
    char target[PATH_MAX], current[PROC_PIDPATHINFO_MAXSIZE];
    if (!realpath(path,target)) return NO;
    int size=proc_listpids(PROC_UID_ONLY,getuid(),NULL,0);
    if (size<=0 || size>INT_MAX/2) return NO;
    NSMutableData *buffer=[NSMutableData dataWithLength:size*2];
    pid_t *pids=buffer.mutableBytes;
    int n=proc_listpids(PROC_UID_ONLY,getuid(),pids,size*2);
    if (n<=0 || n>=size*2) return NO;
    for (int i=0;i<n/sizeof(pid_t);i++) {
        if (pids[i]>0 && pids[i]!=getpid() && proc_pidpath(pids[i],current,sizeof current)>0 &&
            !strcmp(current,target)) return NO;
    }
    return YES;
}

static int MZLockHelper(NSString *app,int mode) {
    NSString *file=[app stringByAppendingPathComponent:MZBinary];
    if (![file.stringByResolvingSymlinksInPath isEqual:file]) return -1;
    int fd=open(file.fileSystemRepresentation,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    if (fd<0) return -1;
    if (flock(fd,mode|LOCK_NB)) { close(fd);return -1; }
    return fd;
}

// 0: previous copy retained in staging, 1: no change, 2: manual recovery.
static int MZExchange(NSString *installed,NSString *candidate,
                      BOOL (*compatible)(NSString *,NSString *)) {
    int current=MZLockHelper(installed,LOCK_EX), incoming=MZLockHelper(candidate,LOCK_EX);
    @try {
        if (current<0 || incoming<0 || !MZIdle(installed)) {
            fputs("Helper busy or unavailable. Quit it when idle and rerun the installer.\n",stderr);
            return 1;
        }
        if (!compatible(installed,candidate)) {
            fputs("Helper update requires a newer build with the same signer and compatible signing requirements.\n",stderr);
            return 1;
        }
        const char *a=installed.fileSystemRepresentation,*b=candidate.fileSystemRepresentation;
        if (!MZIdle(installed) || renamex_np(a,b,RENAME_SWAP)!=0) {
            fputs("Could not safely exchange helper applications. Retry when idle.\n",stderr);
            return 1;
        }
        if (MZIdle(candidate) && compatible(candidate,installed)) return 0;
        if (renamex_np(a,b,RENAME_SWAP)!=0) return 2;
        fputs("Helper update could not be verified. Restored the previous copy.\n",stderr);
        return 1;
    } @finally {
        if (current>=0) close(current);
        if (incoming>=0) close(incoming);
    }
}

static int MZInstallUpdate(void) {
    NSString *candidate=NSBundle.mainBundle.bundlePath;
    NSString *stage=candidate.stringByDeletingLastPathComponent;
    NSString *root=stage.stringByDeletingLastPathComponent;
    NSString *home=NSProcessInfo.processInfo.environment[@"HOME"];
    NSString *apps=[home stringByAppendingPathComponent:@"Applications"];
    if (![candidate.lastPathComponent isEqual:MZHelperName] || ![stage.lastPathComponent hasPrefix:@".morphz-cu."] ||
        ![root isEqual:apps.stringByResolvingSymlinksInPath] || !home.isAbsolutePath) return 1;
    return MZExchange([root stringByAppendingPathComponent:MZHelperName],candidate,MZUpgradeAllowed);
}
