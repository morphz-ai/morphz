// Isolated preferences and mock confirmations only. No actual access grants.
#import "../mac_trust.h"
#import <assert.h>
int main(void) {
    @autoreleasepool {
        NSString *suite=[@"test.morphz." stringByAppendingString:NSUUID.UUID.UUIDString];
        NSString *a=[suite stringByAppendingString:@"/a:morphz"];
        NSString *b=[suite stringByAppendingString:@"/b/morphz"];
        NSUserDefaults *prefs=[[NSUserDefaults alloc] initWithSuiteName:suite];
        [prefs setObject:[a stringByAppendingString:@":h1"] forKey:@"approvedRuntime"];
        __block int confirmations=0;
        BOOL (^accept)(void)=^BOOL{ confirmations++;return YES; };
        BOOL (^deny)(void)=^BOOL{ confirmations++;return NO; };
        assert(authorizePeer(prefs,b,@"h2",nil,accept));
        assert(authorizePeer(prefs,a,@"h1",nil,deny)); // old exact grant survives
        assert(![prefs objectForKey:@"approvedRuntime"]);
        assert(confirmations==1);
        prefs=[[NSUserDefaults alloc] initWithSuiteName:suite];
        assert(authorizePeer(prefs,a,@"h1",nil,deny));
        assert(authorizePeer(prefs,b,@"h2",nil,deny));
        assert(!authorizePeer(prefs,b,@"h1",nil,deny)); // moved or replaced
        assert(authorizePeer(prefs,b,@"h2",nil,deny));
        assert(confirmations==2);
        forgetPeer(prefs,a);
        assert(!authorizePeer(prefs,a,@"h1",nil,deny));
        assert(authorizePeer(prefs,b,@"h2",nil,deny));
        assert(confirmations==3);
        assert(authorizePeer(prefs,a,@"h3",@"apple:team:app:requirement",^BOOL{
            assert(!authorizePeer(prefs,a,@"h3",@"apple:team:app:requirement",accept));
            return accept();
        }));
        assert(authorizePeer(prefs,a,@"h4",@"apple:team:app:requirement",deny));
        assert(confirmations==4);
        assert(!authorizePeer(prefs,a,@"h4",@"apple:other:app:requirement",deny));
        assert(!authorizePeer(prefs,a,@"h4",@"apple:team:app:changed",deny));
        assert(!authorizePeer(prefs,a,@"h4",nil,deny));
        assert(confirmations==7);
        [prefs removePersistentDomainForName:suite];
        for(NSString *path in @[a,b]) unlink([NSTemporaryDirectory() stringByAppendingPathComponent:runtimeKey(path)].fileSystemRepresentation);
        puts("macOS: peer reuse, concurrent prompts, identity changes and revocation passed");
    }
}
