Pod::Spec.new do |s|
  s.name             = 'OutpostPush'
  s.version          = '0.1.0'
  s.summary          = 'Outpost native iOS push Expo bridge'
  s.description      = 'Expo Modules Core bridge and AppDelegate subscriber for OutpostPushCore used by the main app target.'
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

  s.source_files = 'Expo/**/*.{swift,h,m}'
  s.frameworks   = 'Foundation', 'Security', 'UIKit', 'UserNotifications'
  s.dependency   'OutpostPushCore'
  s.dependency   'OutpostAuthStoreCore'
  s.dependency   'ExpoModulesCore'
end
