Pod::Spec.new do |s|
  s.name                = 'SherpaOnnxC'
  s.version             = '2.0.3'
  s.summary             = 'Sherpa-ONNX C API with statically linked ONNX Runtime'
  s.license             = 'Apache-2.0'
  s.author              = 'The Sherpa-ONNX contributors'
  s.homepage            = 'https://github.com/k2-fsa/sherpa-onnx'
  s.platform            = :ios, '17.0'
  s.source              = {
    :http => 'https://github.com/k2-fsa/sherpa-onnx/releases/download/xcframework/sherpa-onnx-v2.0.3-ios-shared-onnxruntime-static.xcframework.zip',
    :sha256 => '6e35088e42c7ccbacea6377d198cca5e0e05262b11f17c9225af445a5bbb5c5e'
  }
  s.vendored_frameworks = 'SherpaOnnxC.xcframework'
end
