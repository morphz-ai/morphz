// Exercise the real socket audit tokens, then use synthetic identities and
// isolated preferences. No screen access, input, or saved user grants.
#import "../mac_trust.h"
#import <assert.h>

static void socketIdentities(void) {
    char dir[]="/tmp/mz-peer.XXXXXX";
    assert(mkdtemp(dir));
    struct sockaddr_un addr={.sun_family=AF_UNIX};
    snprintf(addr.sun_path,sizeof(addr.sun_path),"%s/check",dir);
    int server=socket(AF_UNIX,SOCK_STREAM,0),client=socket(AF_UNIX,SOCK_STREAM,0);
    assert(server>=0 && client>=0);
    assert(!bind(server,(struct sockaddr *)&addr,sizeof(addr)) && !listen(server,1));
    assert(!connect(client,(struct sockaddr *)&addr,sizeof(addr)));
    int peer=accept(server,NULL,NULL);
    unlink(addr.sun_path);
    rmdir(dir);
    assert(peer>=0);
    NSDictionary *me=MZSelfIdentity();
    assert(me && [me[@"hash"] length] && [me[@"path"] length]);
    for (NSNumber *fd in @[@(peer),@(client)]) {
        NSDictionary *other=MZSocketIdentity(fd.intValue);
        assert([me[@"hash"] isEqual:other[@"hash"]]);
        assert([me[@"path"] isEqual:other[@"path"]]);
    }
    assert(MZSocketIdentity(-1)==nil);
    close(peer);
    close(client);
    close(server);
}

int main(void) {
    @autoreleasepool {
        socketIdentities();
        NSString *suite=[@"test.morphz." stringByAppendingString:NSUUID.UUID.UUIDString];
        NSUserDefaults *prefs=[[NSUserDefaults alloc] initWithSuiteName:suite];
        NSData *signer=[@"installation" dataUsingEncoding:NSUTF8StringEncoding];
        NSMutableDictionary *info=[@{@"CFBundleIdentifier":@"ai.morphz.computer-use",
                                      @"CFBundleExecutable":@"MorphzComputer"} mutableCopy];
        NSMutableDictionary *app=[@{@"id":@"ai.morphz.computer-use",@"certificate":signer,@"plist":info} mutableCopy];
        NSMutableDictionary *runtime=[@{@"path":@"/app/morphz",@"id":@"ai.morphz.runtime",
                                          @"hash":@"r1",@"certificate":signer} mutableCopy];
        NSMutableDictionary *edge=[@{@"path":@"/node/morphz-edge",@"id":@"morphz_edge-0123456789abcdef",
                                       @"hash":@"e1",@"certificate":signer} mutableCopy];
        assert(!peerDenial(prefs,app,runtime));
        assert(!peerDenial(prefs,app,edge));
        runtime[@"hash"]=@"r2";
        runtime[@"id"]=@"morphz-0123456789abcdef";
        edge[@"hash"]=@"e2";
        assert(!peerDenial(prefs,app,runtime) && !peerDenial(prefs,app,edge));
        assert(![prefs persistentDomainForName:suite].count);
        forgetPeer(prefs,edge[@"path"]);
        prefs=[[NSUserDefaults alloc] initWithSuiteName:suite];
        edge[@"hash"]=@"e3";
        assert([peerDenial(prefs,app,edge) isEqual:@"peer_revoked"]);
        assert(!peerDenial(prefs,app,runtime));
        restorePeer(prefs,edge[@"path"]);
        assert(!peerDenial(prefs,app,edge));
        // Role, filename, certificate and signed bundle identity must all agree.
        for (NSString *identifier in @[@"ai.morphz.runtime",@"morphz_edge-xyz",@"morphz-bad",@""]) {
            edge[@"id"]=identifier;
            assert([peerDenial(prefs,app,edge) isEqual:@"peer_untrusted"]);
        }
        edge[@"id"]=@"ai.morphz.edge";
        edge[@"path"]=@"/node/morphz-edge-extra";
        assert(!MZTrustedPair(app,edge));
        edge[@"path"]=@"/node/morphz-edge";
        info[@"CFBundleIdentifier"]=@"other";
        assert(!MZTrustedPair(app,edge));
        info[@"CFBundleIdentifier"]=@"ai.morphz.computer-use";
        edge[@"certificate"]=[@"different" dataUsingEncoding:NSUTF8StringEncoding];
        assert(!MZTrustedPair(app,edge));
        assert(!MZTrustedPair(nil,edge) && !MZTrustedPair(app,nil));
        // No signer means no cross-build continuity. Only the sealed role pin works.
        app[@"certificate"]=NSData.data;
        edge[@"certificate"]=NSData.data;
        assert(!MZTrustedPair(app,edge));
        info[@"MZRuntimeCDHash"]=edge[@"hash"];
        assert(!MZTrustedPair(app,edge));
        info[@"MZEdgeCDHash"]=edge[@"hash"];
        assert(MZTrustedPair(app,edge));
        edge[@"hash"]=@"replacement";
        assert(!MZTrustedPair(app,edge));
        [prefs removePersistentDomainForName:suite];
        puts("macOS: live socket identity, authenticated reconnect, role binding, revocation and sealed hashes passed");
    }
}
