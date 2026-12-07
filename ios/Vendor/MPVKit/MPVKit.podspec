Pod::Spec.new do |s|
  s.name = 'MPVKit'
  s.version = '1.0.0'
  s.summary = 'Prebuilt libmpv XCFrameworks for iOS (mpv v0.41.0, LGPL build)'
  s.homepage = 'https://github.com/mpvkit/MPVKit'
  s.license = { :type => 'LGPL-2.1' }
  s.author = 'mpvkit'
  s.platform = :ios, '15.0'
  # The XCFrameworks are fetched by the Podfile (lx_fetch_mpvkit_xcframeworks)
  # before this pod is installed; s.source is only a fallback pointer.
  s.source = { :http => 'https://github.com/mpvkit/MPVKit/releases/download/1.0.0/Libmpv.xcframework.zip' }
  s.vendored_frameworks = 'Libass.xcframework', 'Libavcodec.xcframework', 'Libavdevice.xcframework', 'Libavfilter.xcframework', 'Libavformat.xcframework', 'Libavutil.xcframework', 'Libbluray.xcframework', 'Libcrypto.xcframework', 'Libdav1d.xcframework', 'Libdovi.xcframework', 'Libfreetype.xcframework', 'Libfribidi.xcframework', 'Libharfbuzz.xcframework', 'Libmpv.xcframework', 'Libplacebo.xcframework', 'Libshaderc_combined.xcframework', 'Libssl.xcframework', 'Libswresample.xcframework', 'Libswscale.xcframework', 'Libuavs3d.xcframework', 'Libuchardet.xcframework', 'Libunibreak.xcframework', 'MoltenVK.xcframework', 'gmp.xcframework', 'gnutls.xcframework', 'hogweed.xcframework', 'lcms2.xcframework', 'nettle.xcframework'
  s.frameworks = 'AVFoundation', 'CoreAudio', 'AudioToolbox', 'CoreVideo', 'CoreFoundation', 'CoreMedia', 'Metal', 'VideoToolbox'
  s.libraries = 'bz2', 'iconv', 'expat', 'resolv', 'xml2', 'z', 'c++'
end
