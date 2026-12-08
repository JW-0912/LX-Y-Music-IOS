// LxMusicMobile-Bridging-Header.h — NEW FILE (first Swift in the app target)
//
// Place in: ios/LxMusicMobile/LxMusicMobile-Bridging-Header.h
// Build setting to add (app target, Debug AND Release):
//   SWIFT_OBJC_BRIDGING_HEADER = LxMusicMobile/LxMusicMobile-Bridging-Header.h
//   (see SPM-AE.md — the pbxproj has no bridging header today; the app
//   target has zero Swift files and SWIFT_VERSION = 5.0 in both configs.)
//
// Purpose: let AetherPlayerModule.swift see the Objective-C symbols it needs
// (React Native bridge types). Swift files import React/RCTBridgeModule.h
// etc. via this header; the reverse direction (Obj-C seeing the Swift class)
// is handled by the generated -Swift.h header, imported by
// AetherPlayerModuleBridge.m.
//
// NOTE: React Native's own headers are modules; the imports below are the
// standard ones for a Swift RCTEventEmitter. If CI reports a missing header,
// the fallback is to import them in AetherPlayerModuleBridge.m instead and
// keep this header minimal (it may even end up empty apart from this comment
// — an empty bridging header is valid and still triggers Swift/Obj-C
// bridging for the target).

#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
