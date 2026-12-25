import Foundation
import Vision
import CoreGraphics

// One native, authorized seat crop via stdin. No model sees an order or table ID.
func analyse() throws {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard input.count > 4 else { exit(2) }
    let w = Int(input[0])*256 + Int(input[1])
    let h = Int(input[2])*256 + Int(input[3])
    guard w >= 32, h >= 32, w <= 640, h <= 480, input.count == 4 + w*h*3,
          let provider = CGDataProvider(data: input.dropFirst(4) as CFData),
          let image = CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 24,
                              bytesPerRow: w*3, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                              provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
    else { exit(3) }

    let handler = VNImageRequestHandler(cgImage: image, orientation: .up)
    let people = VNClassifyImageRequest()
    let full = VNDetectHumanRectanglesRequest()
    full.upperBodyOnly = false
    let upper = VNDetectHumanRectanglesRequest()
    upper.upperBodyOnly = true
    let pose = VNDetectHumanBodyPoseRequest()
    try handler.perform([people, full, upper, pose])
    // Always run both directions on the same crop. Map the second view
    // back to native coordinates. Together they still count as one frame.
    let mirrored = VNImageRequestHandler(cgImage: image, orientation: .upMirrored)
    let mirrorFull = VNDetectHumanRectanglesRequest()
    mirrorFull.upperBodyOnly = false
    let mirrorUpper = VNDetectHumanRectanglesRequest()
    mirrorUpper.upperBodyOnly = true
    try mirrored.perform([mirrorFull, mirrorUpper])
    guard let others = mirrorFull.results, let tops = mirrorUpper.results,
          let probability = people.results?.first(where: { $0.identifier == "people" })?.confidence,
          let bodies = full.results, let torsos = upper.results, let poses = pose.results
    else { exit(4) }
    func boxes(_ items: [VNHumanObservation], flip: Bool = false) -> [[Double]] {
        return items.map {
            let b = $0.boundingBox
            return [Double($0.confidence), flip ? 1-b.maxX : b.minX, 1-b.maxY,
                    flip ? 1-b.minX : b.maxX, 1-b.minY]
        }
    }
    // Retain no keypoints. Visible straight legs can veto a standing passer-by.
    var upright = false, joints = 0
    for person in poses {
        let points = try person.recognizedPoints(.all)
        joints = max(joints, points.values.filter { $0.confidence >= 0.4 }.count)
        let limbs: [[VNHumanBodyPoseObservation.JointName]] = [
            [.leftHip,.leftKnee,.leftAnkle], [.rightHip,.rightKnee,.rightAnkle]]
        for leg in limbs {
            let p = leg.compactMap { points[$0] }.filter { $0.confidence >= 0.4 }
            if p.count == 3 && p[0].y-p[1].y > 0.10 && p[1].y-p[2].y > 0.10 &&
                abs(p[0].x-p[2].x) < 0.14 { upright = true }
        }
    }
    let result: [String:Any] = [
        "full": boxes(bodies), "upper": boxes(torsos), "upright": upright, "joints": joints,
        "mirrorFull": boxes(others, flip: true), "mirrorUpper": boxes(tops, flip: true),
        "people": probability]
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
}
do { try analyse() } catch { exit(6) }
