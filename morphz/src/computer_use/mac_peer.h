// Both ends of the private socket validate the live peer before exchanging
// anything except status. Neither the path nor an identity from the wire is a grant.
#pragma once
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

static NSString *MZHex(NSData *data) {
    if (!data.length) return nil;
    const unsigned char *bytes=data.bytes;
    NSMutableString *s=[NSMutableString stringWithCapacity:data.length*2];
    for (NSUInteger i=0;i<data.length;i++) [s appendFormat:@"%02x",bytes[i]];
    return s;
}

static NSDictionary *MZStaticIdentity(SecStaticCodeRef disk) {
    CFDictionaryRef raw=NULL;
    if (SecStaticCodeCheckValidity(disk,kSecCSStrictValidate,NULL)!=errSecSuccess ||
        SecCodeCopySigningInformation(disk,kSecCSSigningInformation,&raw)!=errSecSuccess) return nil;
    NSDictionary *info=CFBridgingRelease(raw);
    NSURL *url=info[(__bridge NSString *)kSecCodeInfoMainExecutable];
    NSString *identifier=info[(__bridge NSString *)kSecCodeInfoIdentifier];
    NSString *hash=MZHex(info[(__bridge NSString *)kSecCodeInfoUnique]);
    NSArray *chain=info[(__bridge NSString *)kSecCodeInfoCertificates];
    NSData *leaf=chain.count ? CFBridgingRelease(SecCertificateCopyData((__bridge SecCertificateRef)chain.firstObject)) : nil;
    if (!url.isFileURL || !identifier.length || !hash.length || (chain.count && !leaf.length)) return nil;
    return @{@"path":url.path.stringByResolvingSymlinksInPath, @"id":identifier, @"hash":hash,
             @"certificate":leaf ?: NSData.data,
             @"plist":info[(__bridge NSString *)kSecCodeInfoPList] ?: @{}};
}

static NSDictionary *MZIdentity(SecCodeRef running) {
    SecStaticCodeRef disk=NULL;
    if (SecCodeCheckValidity(running,kSecCSDefaultFlags,NULL)!=errSecSuccess ||
        SecCodeCopyStaticCode(running,kSecCSDefaultFlags,&disk)!=errSecSuccess) return nil;
    NSDictionary *identity=MZStaticIdentity(disk);
    CFRelease(disk);
    return identity;
}

static NSDictionary *MZSelfIdentity(void) {
    SecCodeRef code=NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags,&code)!=errSecSuccess) return nil;
    NSDictionary *identity=MZIdentity(code);
    CFRelease(code);
    return identity;
}

static NSDictionary *MZSocketIdentity(int fd) {
    uid_t uid;
    gid_t gid;
    audit_token_t token={0};
    socklen_t size=sizeof(token);
    if (getpeereid(fd,&uid,&gid) || uid!=getuid() ||
        getsockopt(fd,SOL_LOCAL,LOCAL_PEERTOKEN,&token,&size) || size!=sizeof(token)) return nil;
    // An audit token is tied to this process instance, even if a PID is reused.
    NSDictionary *attributes=@{(__bridge NSString *)kSecGuestAttributeAudit:
                                   [NSData dataWithBytes:&token length:sizeof(token)]};
    SecCodeRef guest=NULL;
    if (SecCodeCopyGuestWithAttributes(NULL,(__bridge CFDictionaryRef)attributes,
                                       kSecCSDefaultFlags,&guest)!=errSecSuccess) return nil;
    NSDictionary *identity=MZIdentity(guest);
    CFRelease(guest);
    return identity;
}

static BOOL MZClientIdentifier(NSString *identifier,BOOL edge) {
    if ([identifier isEqual:edge ? @"ai.morphz.edge" : @"ai.morphz.runtime"] ||
        [identifier isEqual:edge ? @"morphz-edge" : @"morphz"]) return YES;
    // Cargo-generated signing identifiers on development machines.
    NSString *prefix=edge ? @"morphz_edge-" : @"morphz-";
    return [identifier hasPrefix:prefix] && identifier.length==prefix.length+16 &&
        [[identifier substringFromIndex:prefix.length] rangeOfCharacterFromSet:
            [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"].invertedSet].location==NSNotFound;
}

static BOOL MZTrustedPair(NSDictionary *helper,NSDictionary *client) {
    if (![helper[@"id"] isEqual:@"ai.morphz.computer-use"] ||
        ![helper[@"plist"][@"CFBundleIdentifier"] isEqual:@"ai.morphz.computer-use"] ||
        ![helper[@"plist"][@"CFBundleExecutable"] isEqual:@"MorphzComputer"]) return NO;
    NSString *name=[client[@"path"] lastPathComponent];
    BOOL edge=[name isEqual:@"morphz-edge"];
    if (!edge && ![name isEqual:@"morphz"]) return NO;
    NSData *signer=helper[@"certificate"];
    if (signer.length) {
        // Compare the actual signing certificate, never its common name.
        return [signer isEqual:client[@"certificate"]] && MZClientIdentifier(client[@"id"],edge);
    }
    // A distribution without a signing identity can only vouch for its
    // exact packaged executables. The pins are sealed inside the helper.
    NSString *pin=helper[@"plist"][edge ? @"MZEdgeCDHash" : @"MZRuntimeCDHash"];
    return ![client[@"certificate"] length] && [pin isKindOfClass:NSString.class] &&
        pin.length && [pin isEqual:client[@"hash"]];
}
