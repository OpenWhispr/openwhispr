import CryptoKit
import ExpoModulesCore
import Foundation

public class GigaamASRModule: Module {
  public func definition() -> ModuleDefinition {
    Name("GigaamASR")

    AsyncFunction("modelRoot") { () throws -> String in
      let support = try FileManager.default.url(
        for: .applicationSupportDirectory, in: .userDomainMask,
        appropriateFor: nil, create: true)
      var root = support.appendingPathComponent("GigaAM", isDirectory: true)
      try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
      var resources = URLResourceValues()
      resources.isExcludedFromBackup = true
      try root.setResourceValues(resources)
      return root.absoluteString
    }

    AsyncFunction("verifyFile") { (uri: String, expected: String) throws -> Bool in
      let file = try FileHandle(forReadingFrom: Self.fileURL(uri))
      defer { try? file.close() }

      var sha256 = SHA256()
      while let data = try file.read(upToCount: 1024 * 1024), !data.isEmpty {
        sha256.update(data: data)
      }
      return sha256.finalize().map { String(format: "%02x", $0) }.joined() == expected
    }

    AsyncFunction("transcribe") { (wavUri: String, modelDirectoryUri: String) throws -> String in
      let recognizer = GigaamRecognizer(modelDirectory: try Self.fileURL(modelDirectoryUri))
      return try recognizer.transcribe(wav: Self.fileURL(wavUri))
    }
  }

  private static func fileURL(_ uri: String) throws -> URL {
    guard let url = URL(string: uri), url.isFileURL else {
      throw GigaamError.invalidRecording
    }
    return url
  }
}
