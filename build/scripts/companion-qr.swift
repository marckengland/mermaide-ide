// Decode only the isolated smoke fixture's QR, without clipboard access or saved credentials.
import Foundation
import CoreImage
let bytes = FileHandle.standardInput.readDataToEndOfFile()
guard let image = CIImage(data: bytes),
      let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: CIContext(), options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]),
      let code = (detector.features(in: image).first as? CIQRCodeFeature)?.messageString
else { exit(1) }
FileHandle.standardOutput.write(Data(code.utf8))
