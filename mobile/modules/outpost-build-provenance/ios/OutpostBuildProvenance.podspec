Pod::Spec.new do |s|
  s.name             = 'OutpostBuildProvenance'
  s.version          = '0.1.0'
  s.summary          = 'Outpost immutable native build provenance reader'
  s.description      = 'Reads immutable native build commit SHA and build channel directly from iOS Info.plist metadata independently of OTA JS manifests.'
  s.homepage         = 'https://github.com/tumbleweedlabs/outpost'
  s.license          = 'MIT'
  s.author           = 'Tumbleweed Labs'
  s.source           = { :git => 'https://github.com/tumbleweedlabs/outpost.git', :tag => s.version.to_s }
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.static_framework = true
  s.default_subspec  = 'Expo'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.subspec 'Core' do |core|
    core.source_files = 'Core/**/*.swift'
    core.frameworks   = 'Foundation'
  end

  s.subspec 'Expo' do |expo|
    expo.source_files = 'Expo/**/*.swift'
    expo.frameworks   = 'Foundation'
    expo.dependency   'OutpostBuildProvenance/Core'
    expo.dependency   'ExpoModulesCore'
  end
end
