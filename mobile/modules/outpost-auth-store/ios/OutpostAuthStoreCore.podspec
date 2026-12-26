Pod::Spec.new do |s|
  s.name             = 'OutpostAuthStoreCore'
  s.version          = '0.1.0'
  s.summary          = 'Outpost native auth credential store core (pure Swift)'
  s.description      = 'Plain Foundation + Security core usable by standalone native targets (OutpostAuthRefreshHelper, Share Extension, Notification Service Extension, File Provider) and OutpostAuthStore without loading React Native or ExpoModulesCore (ADR-0035).'
  s.homepage         = 'https://github.com/tumbleweedlabs/outpost'
  s.license          = 'MIT'
  s.author           = 'Tumbleweed Labs'
  s.source           = { :git => 'https://github.com/tumbleweedlabs/outpost.git', :tag => s.version.to_s }
  s.platforms        = { :ios => '16.4' }
  s.swift_version    = '5.9'
  s.static_framework = true

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  s.source_files = 'Core/**/*.swift'
  s.frameworks   = 'Foundation', 'Security'
end
