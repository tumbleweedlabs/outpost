Pod::Spec.new do |s|
  s.name             = 'OutpostFileProviderCore'
  s.version          = '0.1.0'
  s.summary          = 'Outpost pure-Swift iOS File Provider extension core'
  s.description      = 'Plain Foundation + UniformTypeIdentifiers + CryptoKit core usable by the pure-Swift OutpostFileProvider extension and OutpostFileProvider without loading React Native, Hermes, ExpoModulesCore, or SQLite (ADR-0035 / ADR-0036).'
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
  s.frameworks   = 'Foundation', 'UniformTypeIdentifiers', 'CryptoKit'
  s.dependency   'OutpostAuthStoreCore'
  s.dependency   'OutpostTusCore'
end
