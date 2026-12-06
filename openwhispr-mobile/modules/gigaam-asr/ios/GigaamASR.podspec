Pod::Spec.new do |s|
  s.name             = 'GigaamASR'
  s.version          = '1.0.0'
  s.summary          = 'On-device GigaAM CTC transcription for OpenWhispr'
  s.license          = 'MIT'
  s.author           = 'OpenWhispr Team'
  s.homepage         = 'https://github.com/OpenWhispr/openwhispr'
  s.source           = { :git => 'https://github.com/OpenWhispr/openwhispr.git' }
  s.platform         = :ios, '17.0'
  s.swift_version    = '5.9'
  s.static_framework = true
  s.source_files     = '*.swift'
  s.dependency 'ExpoModulesCore'
  s.dependency 'SherpaOnnxC', '2.0.3'
end
