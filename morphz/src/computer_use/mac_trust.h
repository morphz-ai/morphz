// Revocation is a separate, durable, per-installation veto. Successful
// handshakes never write preferences or reinstate a revoked client.
#pragma once
#import <CommonCrypto/CommonDigest.h>
#import "mac_peer.h"

static NSString *runtimeKey(NSString *path) {
    NSData *data=[path dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes,(CC_LONG)data.length,digest);
    return MZHex([NSData dataWithBytes:digest length:sizeof(digest)]);
}

static BOOL peerRevoked(NSUserDefaults *defaults,NSString *path) {
    return [defaults boolForKey:[@"revokedRuntime." stringByAppendingString:runtimeKey(path)]];
}

static void forgetPeer(NSUserDefaults *defaults,NSString *path) {
    if (!path.length) return;
    NSString *key=runtimeKey(path);
    [defaults setBool:YES forKey:[@"revokedRuntime." stringByAppendingString:key]];
    [defaults removeObjectForKey:[@"approvedRuntime." stringByAppendingString:key]];
    NSString *old=[defaults stringForKey:@"approvedRuntime"];
    if ([old hasPrefix:[path stringByAppendingString:@":"]]) [defaults removeObjectForKey:@"approvedRuntime"];
    [defaults synchronize];
}

// Only the local menu can lift a block. It cannot create a trust grant.
static void restorePeer(NSUserDefaults *defaults,NSString *path) {
    if (!path.length) return;
    [defaults removeObjectForKey:[@"revokedRuntime." stringByAppendingString:runtimeKey(path)]];
    [defaults synchronize];
}

static NSString *peerDenial(NSUserDefaults *defaults,NSDictionary *helper,NSDictionary *client) {
    if (!MZTrustedPair(helper,client)) return @"peer_untrusted";
    if (peerRevoked(defaults,client[@"path"])) return @"peer_revoked";
    return nil;
}
