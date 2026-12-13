// A live view is independent of the model's one-shot observation. Keep one
// compressed frame per actively watched window/quality, never a frame history.
// The helper's RPC reader is serial. ScreenCaptureKit delivers on a separate
// queue and a one-shot lease stops capture when the viewer goes away.
#import <CoreMedia/CoreMedia.h>
#import <VideoToolbox/VideoToolbox.h>

static NSDictionary *encodeWindow(CGImageRef image) {
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
    NSData *jpeg = [rep representationUsingType:NSBitmapImageFileTypeJPEG
        properties:@{NSImageCompressionFactor:@0.74}];
    if (!jpeg || jpeg.length > 2*1024*1024) return nil;
    return @{@"width":@(CGImageGetWidth(image)), @"height":@(CGImageGetHeight(image)),
             @"jpeg":[jpeg base64EncodedStringWithOptions:0]};
}

static SCStreamConfiguration *windowConfiguration(SCWindow *window, NSUInteger maxSide) {
    SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
    CGFloat length = MAX(window.frame.size.width,window.frame.size.height);
    CGFloat scale = MIN(1.0,maxSide/MAX(1.0,length));
    config.width = MAX(1,round(window.frame.size.width*scale));
    config.height = MAX(1,round(window.frame.size.height*scale));
    config.showsCursor = NO;
    config.ignoreShadowsSingleWindow = YES;
    config.scalesToFit = YES;
    config.capturesAudio = NO;
    return config;
}

static NSDictionary *currentPixels(NSDictionary *image, NSString *previous) {
    if (!previous || ![image[@"preview_id"] isEqual:previous]) return image;
    return @{@"preview_id":previous,@"unchanged":@YES,@"width":image[@"width"],@"height":image[@"height"]};
}

// Track a capture from its start request through the asynchronous stop
// acknowledgement, even after an expired viewer has left the registry.
static dispatch_group_t captureLifetimes(void) {
    static dispatch_group_t group;
    static dispatch_once_t once;
    dispatch_once(&once,^{group=dispatch_group_create();});
    return group;
}
static void stopStream(SCStream *stream) {
    if (!stream) return;
    [stream stopCaptureWithCompletionHandler:^(NSError *error) {
        dispatch_group_leave(captureLifetimes());
    }];
}

@interface MZWindowFeed:NSObject <SCStreamOutput,SCStreamDelegate>
@property(nonatomic) NSCondition *gate;
@property(nonatomic) NSDictionary *frame;
@property(nonatomic) NSDictionary *window;
@property(nonatomic) NSString *epoch;
@property(nonatomic) SCStream *stream;
@property(nonatomic) BOOL starting;
@property(nonatomic) BOOL ended;
@property(nonatomic) NSTimeInterval until;
-(void)start:(NSUInteger)length;
-(void)finish;
-(NSDictionary *)read:(NSString *)previous;
@end

@implementation MZWindowFeed
-(instancetype)init {
    if ((self=[super init])) _gate=[NSCondition new];
    return self;
}
-(void)finish {
    [_gate lock];
    // A stop during start must also stop the stream if start succeeds late.
    SCStream *old=_starting ? nil : _stream;
    if (old) _stream=nil;
    _frame=nil;
    _ended=YES;
    [_gate broadcast];
    [_gate unlock];
    stopStream(old);
}
-(void)beginCapture:(SCStream *)stream {
    [_gate lock];
    if (_ended || _stream) { [_gate unlock];return; }
    _stream=stream;
    _starting=YES;
    dispatch_group_enter(captureLifetimes());
    [_gate unlock];
    [stream startCaptureWithCompletionHandler:^(NSError *error) {
        [self.gate lock];
        self.starting=NO;
        if (error) {
            self.stream=nil;
            self.ended=YES;
            self.frame=nil;
            [self.gate broadcast];
        }
        BOOL stop=self.ended && !error;
        if (stop) self.stream=nil;
        [self.gate unlock];
        if (error) dispatch_group_leave(captureLifetimes());
        else if (stop) stopStream(stream);
    }];
}
-(void)start:(NSUInteger)length {
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content, NSError *error) {
        SCWindow *target=nil;
        for (SCWindow *w in content.windows) {
            if (w.windowID==[self.window[@"number"] unsignedIntValue] &&
                w.owningApplication.processID==[self.window[@"pid"] intValue]) {target=w;break;}
        }
        if (!target || error || !unlocked() || !CGPreflightScreenCaptureAccess()) {
            [self finish];return;
        }
        SCStreamConfiguration *config=windowConfiguration(target,length);
        config.minimumFrameInterval=CMTimeMake(1,length<=480 ? 3 : 20);
        config.queueDepth=3;
        config.pixelFormat=kCVPixelFormatType_32BGRA;
        SCContentFilter *filter=[[SCContentFilter alloc] initWithDesktopIndependentWindow:target];
        SCStream *stream=[[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
        dispatch_queue_t queue=dispatch_queue_create("ai.morphz.window.pixels",DISPATCH_QUEUE_SERIAL);
        if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:nil]) {
            [self finish];return;
        }
        [self beginCapture:stream];
    }];
}
-(void)stream:(SCStream *)stream didStopWithError:(NSError *)error { [self finish]; }
-(void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    @autoreleasepool {
        if (type!=SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
        NSArray *attachments=(__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer,false);
        NSNumber *state=attachments.firstObject[SCStreamFrameInfoStatus];
        if (!state || state.integerValue==SCFrameStatusIdle) return;
        if ((state.integerValue!=SCFrameStatusComplete && state.integerValue!=SCFrameStatusStarted) ||
            !unlocked() || !CGPreflightScreenCaptureAccess()) {
            [self finish];return;
        }
        CVPixelBufferRef pixels=CMSampleBufferGetImageBuffer(buffer);
        if (!pixels) return;
        CGImageRef image=NULL;
        if (VTCreateCGImageFromCVPixelBuffer(pixels,NULL,&image)!=noErr || !image) {
            [self finish];return;
        }
        NSMutableDictionary *frame=[encodeWindow(image) mutableCopy];
        CGImageRelease(image);
        if (!frame){ [self finish];return; }
        frame[@"preview_id"]=[NSUUID.UUID.UUIDString.lowercaseString stringByReplacingOccurrencesOfString:@"-" withString:@""];
        [_gate lock];
        if (!_ended && stream==_stream && ![_frame[@"jpeg"] isEqual:frame[@"jpeg"]]) {
            _frame=frame;
            [_gate signal];
        }
        [_gate unlock];
    }
}
-(NSDictionary *)read:(NSString *)previous {
    [_gate lock];
    NSDate *deadline=[NSDate dateWithTimeIntervalSinceNow:2];
    while (!_ended && !_frame && [_gate waitUntilDate:deadline]) {}
    NSDictionary *frame=_frame;
    BOOL ended=_ended;
    [_gate unlock];
    return frame ? currentPixels(frame,previous) :
        failure(ended?@"window_stream_unavailable":@"window_stream_timeout");
}
@end

static void expireFeed(NSMutableDictionary *feeds,NSString *key,MZWindowFeed *feed) {
    NSTimeInterval delay=feed.until-NSProcessInfo.processInfo.systemUptime;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)(MAX(delay,0)*NSEC_PER_SEC)),
        dispatch_get_global_queue(QOS_CLASS_UTILITY,0),^{
        @synchronized(feeds) {
            if (feeds[key]!=feed) return;
            if (feed.until>NSProcessInfo.processInfo.systemUptime) {
                expireFeed(feeds,key,feed);return;
            }
            [feed finish];
            [feeds removeObjectForKey:key];
        }
    });
}

static NSMutableDictionary *windowFeeds(void) {
    static NSMutableDictionary *feeds;
    static dispatch_once_t once;
    dispatch_once(&once,^{feeds=[NSMutableDictionary dictionary];});
    return feeds;
}
static BOOL closingFeeds=NO;
void morphz_stop_window_feeds(NSString *window) {
    NSMutableDictionary *feeds=windowFeeds();
    @synchronized(feeds) {
        if (!window) closingFeeds=YES;
        for (NSString *key in feeds.allKeys) {
            MZWindowFeed *feed=feeds[key];
            if (window && ![feed.window[@"window"] isEqual:window]) continue;
            [feed finish];
            [feeds removeObjectForKey:key];
        }
    }
}

// Only wait on the connection worker. AppKit stays responsive during teardown.
void morphz_drain_window_feeds(void) {
    morphz_stop_window_feeds(nil);
    if (dispatch_group_wait(captureLifetimes(), dispatch_time(DISPATCH_TIME_NOW, 3*NSEC_PER_SEC)))
        NSLog(@"Morphz Computer Use: timed out waiting for capture shutdown");
}

static NSDictionary *liveWindow(NSDictionary *win,NSDictionary *request) {
    NSMutableDictionary *feeds=windowFeeds();
    NSUInteger length=[request[@"max_side"] unsignedIntegerValue];
    NSString *key=[NSString stringWithFormat:@"%@/%lu",win[@"window"],(unsigned long)length];
    NSString *epoch=request[@"view_epoch"];
    MZWindowFeed *feed;
    @synchronized(feeds) {
        if (closingFeeds) return failure(@"window_stream_closed");
        feed=feeds[key];
        if (feed && (![win isEqual:feed.window] || ![epoch isEqual:feed.epoch])) {
            [feed finish];[feeds removeObjectForKey:key];feed=nil;
        }
        if (!feed) {
            if (feeds.count>=64) return failure(@"window_stream_busy");
            feed=[MZWindowFeed new];
            feed.window=win;
            feed.epoch=epoch;
            feeds[key]=feed;
            [feed start:length];
        }
        if (feed.until) feed.until=NSProcessInfo.processInfo.systemUptime+1.2;
    }
    NSDictionary *result=[feed read:request[@"previous"]];
    @synchronized(feeds) {
        if (feeds[key]==feed && result[@"error"]) {
            [feeds removeObjectForKey:key];
            [feed finish];
        } else if (feeds[key]==feed && !feed.until) {
            feed.until=NSProcessInfo.processInfo.systemUptime+1.2;
            expireFeed(feeds,key,feed);
        }
    }
    return result;
}
