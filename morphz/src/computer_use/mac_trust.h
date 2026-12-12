// This is the helper's peer check, separate from macOS privacy permission
// and from the Runtime's authorization of work on a specific window.
#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#import <sys/file.h>
#import <fcntl.h>
#import <unistd.h>

static NSString *runtimeKey(NSString *path) {
    NSData *data=[path dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes,(CC_LONG)data.length,digest);
    NSMutableString *key=[NSMutableString stringWithString:@"approvedRuntime."];
    for (NSUInteger i=0;i<sizeof digest;i++) [key appendFormat:@"%02x",digest[i]];
    return key;
}

static void clearLegacyGrant(NSUserDefaults *defaults,NSString *path) {
    NSString *old=[defaults stringForKey:@"approvedRuntime"];
    if (!old.length) return;
    NSRange sep=[old rangeOfString:@":" options:NSBackwardsSearch];
    if (sep.location!=NSNotFound && [[old substringToIndex:sep.location] isEqual:path])
        [defaults removeObjectForKey:@"approvedRuntime"];
}

static void forgetPeer(NSUserDefaults *defaults,NSString *path) {
    if (!path.length) return;
    [defaults removeObjectForKey:runtimeKey(path)];
    clearLegacyGrant(defaults,path);
}

static BOOL matchesGrant(NSDictionary *saved,NSString *hash,NSString *signedIdentity) {
    return [saved[@"hash"] isEqual:hash] ||
           (signedIdentity.length && [saved[@"signedIdentity"] isEqual:signedIdentity]);
}

// A given Runtime path has one approved identity. Replacing it must not
// erase grants for other nodes or leave a grant for the previous binary.
static BOOL authorizePeer(NSUserDefaults *defaults,NSString *path,NSString *hash,
                          NSString *signedIdentity, BOOL (^confirm)(void)) {
    if (!path.length || !hash.length) return NO;
    NSString *key=runtimeKey(path);
    NSDictionary *saved=[defaults dictionaryForKey:key];
    if (matchesGrant(saved,hash,signedIdentity)) return YES;

    // Coalesce overlapping setup requests from processes using the same path.
    // The lock contains no grant. A busy peer must not start a second dialog.
    NSString *file=[NSTemporaryDirectory() stringByAppendingPathComponent:key];
    int fd=open(file.fileSystemRepresentation,O_CREAT|O_RDWR|O_NOFOLLOW|O_CLOEXEC,0600);
    if (fd<0) return NO;
    @try {
        if (flock(fd,LOCK_EX|LOCK_NB)!=0) return NO;
        [defaults synchronize];
        saved=[defaults dictionaryForKey:key];
        if (matchesGrant(saved,hash,signedIdentity)) return YES;
        NSString *old=[defaults stringForKey:@"approvedRuntime"];
        BOOL previous=!saved && [old isEqual:[NSString stringWithFormat:@"%@:%@",path,hash]];
        if (!previous && !confirm()) return NO;
        // Preserve an existing exact grant as exact. Only offer future
        // signed updates under the identity disclosed on a fresh approval.
        NSMutableDictionary *record=[@{@"hash":hash} mutableCopy];
        if (!previous && signedIdentity.length) record[@"signedIdentity"]=signedIdentity;
        [defaults setObject:record forKey:key];
        clearLegacyGrant(defaults,path);
        [defaults synchronize];
        return YES;
    } @finally {
        close(fd);
    }
}
