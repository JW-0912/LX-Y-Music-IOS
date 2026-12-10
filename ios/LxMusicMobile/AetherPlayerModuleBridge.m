// AetherPlayerModuleBridge.m — NEW FILE (DRAFT, NOT COMPILED)
//
// Place in: ios/LxMusicMobile/AetherPlayerModuleBridge.m
// Purpose: expose the Swift AetherPlayerModule to React Native. The mpv
// module did this with RCT_REMAP_METHOD inside AppDelegate.mm because it was
// Objective-C++; the Swift module cannot live in AppDelegate.mm, so it gets
// its own bridge file — the standard React Native pattern for Swift modules.
//
// Method surface mirrors MpvPlayerModule 1:1 (AppDelegate.mm @ 5619ca24),
// with ONE addition: openStream takes an extra `startPosition` argument
// (AE loads with startPosition directly; mpv opened then seeked).
//
// IMPORTANT — naming contract with AetherPlayerModule.swift:
// - The Swift class is `@objc(AetherPlayerModule)`, so the module name RN
//   sees is `AetherPlayerModule` — the same name the JS bridge reads from
//   NativeModules.AetherPlayerModule.
// - Each RCT_EXTERN_METHOD below must match a @objc method in the Swift
//   file by selector. Argument labels matter: the Swift signature
//   `openStream(_:headers:volume:rate:autoplay:startPosition:resolver:rejecter:)`
//   produces the selector
//   `openStream:headers:volume:rate:autoplay:startPosition:resolver:rejecter:`.
// - `+requiresMainQueueSetup` is implemented in Swift; do NOT redeclare it here.
// - Event name: the Swift module emits `aether-player-event`; JS subscribes
//   to exactly that string (mirrors `mpv-player-event`).
//
// CI 2026-12-10: this file must NOT import "LxMusicMobile-Swift.h" — the
// generated header already declares @interface AetherPlayerModule, and
// RCT_EXTERN_MODULE below declares it again (duplicate interface
// definition). The standard RN Swift-module pattern is: bridge .m declares
// RCT_EXTERN_MODULE/METHOD only, and never imports the -Swift.h.
// RCT_EXTERN_METHOD bridging of NSDictionary/NSNumber parameters from the
// Swift signatures as written is still being settled by CI.

#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(AetherPlayerModule, RCTEventEmitter)

RCT_EXTERN_METHOD(openStream:(NSString *)urlString
                  headers:(NSDictionary *)headers
                  volume:(nonnull NSNumber *)volume
                  rate:(nonnull NSNumber *)rate
                  autoplay:(nonnull NSNumber *)autoplay
                  startPosition:(nonnull NSNumber *)startPosition
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(pause:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(resume:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(stop:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(reset:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(seekTo:(nonnull NSNumber *)position
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setVolume:(nonnull NSNumber *)volume
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setRate:(nonnull NSNumber *)rate
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getPosition:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getBufferedPosition:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getDuration:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(getState:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

// Now Playing opt-in — OFF by default, see AetherPlayerModule.swift.
// Kept exposed so the decision in PORT-PLAN Q4 can be flipped from JS.
RCT_EXTERN_METHOD(setOwnsAudioNowPlaying:(nonnull NSNumber *)enabled
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

RCT_EXTERN_METHOD(setNowPlayingIdentity:(NSString *)title
                  artist:(NSString *)artist
                  artwork:(NSString *)artwork
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setNowPlayingInfo:(NSDictionary *)info
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)

@end
