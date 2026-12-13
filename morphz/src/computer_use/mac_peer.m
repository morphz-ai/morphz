// Runtime / Edge side. Check the installed application before launching it,
// then independently check the actual peer using its socket audit token.
#import "mac_peer.h"

int morphz_verify_computer_helper(int fd,const char *bundle) {
    @autoreleasepool {
        if (!bundle) return 0;
        NSString *path=[NSString stringWithUTF8String:bundle];
        NSDictionary *helper=nil;
        if (fd<0) {
            SecStaticCodeRef code=NULL;
            NSURL *app=[NSURL fileURLWithPath:path isDirectory:YES];
            if (SecStaticCodeCreateWithPath((__bridge CFURLRef)app,kSecCSDefaultFlags,&code)!=errSecSuccess)
                return 0;
            helper=MZStaticIdentity(code);
            CFRelease(code);
        } else {
            helper=MZSocketIdentity(fd);
        }
        NSString *expected=[path stringByAppendingPathComponent:@"Contents/MacOS/MorphzComputer"];
        if (![helper[@"path"] isEqual:expected]) return 0;
        return MZTrustedPair(helper,MZSelfIdentity()) ? 1 : 0;
    }
}
