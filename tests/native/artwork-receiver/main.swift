import Foundation
import ImageIO

let receiver = ArtworkReceiver { _ in fatalError() }
precondition(receiver.append(Data(count: ArtworkReceiver.limit)))
precondition(!receiver.append(Data([1])))
precondition(!receiver.append(Data()))
let ctx = CGContext(
    data: nil,
    width: 2048,
    height: 1024,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
)!
let bytes = NSMutableData()
let dest = CGImageDestinationCreateWithData(bytes, "public.png" as CFString, 1, nil)!
CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
precondition(CGImageDestinationFinalize(dest))
let image = ArtworkReceiver.thumbnail(bytes as Data)!
precondition(image.width == 512 && image.height == 256)
print(image.width, image.height, image.bytesPerRow * image.height)
