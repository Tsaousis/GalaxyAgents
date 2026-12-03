import CoreGraphics
import Foundation
import ImageIO
import Metal
import UniformTypeIdentifiers

struct TileJob: Decodable {
    let key: String
    let x0: Int
    let y0: Int
    let w: Int
    let h: Int
    let params: [UInt32]
}

struct FrameJob: Decodable {
    let out: String
    let tiles: [TileJob]
}

struct RenderRequest: Decodable {
    let msl: String
    let width: Int
    let height: Int
    let chunk: Int
    let verify: Bool
    let frames: [FrameJob]
}

struct TileTiming: Encodable {
    let key: String
    let gpuMs: Double
    let wallMs: Double
}

struct RenderReport: Encodable {
    let device: String
    let tiles: [TileTiming]
    let totalWallMs: Double
    let totalGpuMs: Double
    let repeatIdentical: Bool?
    let chunkedIdentical: Bool?
}

enum HarnessError: Error {
    case message(String)
}

let workgroupSize = 64
let firstChunk = 4096

func makePipeline(device: MTLDevice, msl: String) throws -> MTLComputePipelineState {
    let options = MTLCompileOptions()
    options.mathMode = .safe
    options.mathFloatingPointFunctions = .precise
    let library = try device.makeLibrary(source: msl, options: options)
    let names = library.functionNames
    guard let name = names.contains("main_") ? "main_" : names.first, let function = library.makeFunction(name: name) else {
        throw HarnessError.message("no kernel function")
    }
    let state = try device.makeComputePipelineState(function: function)
    guard state.maxTotalThreadsPerThreadgroup >= workgroupSize else {
        throw HarnessError.message("kernel needs too many registers for a workgroup of \(workgroupSize): max \(state.maxTotalThreadsPerThreadgroup)")
    }
    return state
}

func runTile(device: MTLDevice, queue: MTLCommandQueue, pipeline: MTLComputePipelineState, tile: TileJob, chunk: Int) throws -> (Data, Double) {
    let n = tile.w * tile.h
    var slots = [UInt32](repeating: 0, count: 16)
    for (index, value) in tile.params.prefix(16).enumerated() { slots[index] = value }
    let baseOffset = slots[1]
    let chunkSize = chunk > 0 ? chunk : firstChunk
    let capacity = (min(chunkSize, n) + workgroupSize - 1) / workgroupSize * workgroupSize
    guard let output = device.makeBuffer(length: max(capacity, workgroupSize) * 4, options: .storageModeShared) else {
        throw HarnessError.message("buffer allocation failed")
    }
    var pixels = Data(count: n * 4)
    var done = 0
    var gpuSeconds = 0.0
    while done < n {
        let count = min(chunkSize, n - done)
        slots[0] = UInt32(count)
        slots[1] = baseOffset &+ UInt32(done)
        guard let commandBuffer = queue.makeCommandBuffer(), let blit = commandBuffer.makeBlitCommandEncoder() else {
            throw HarnessError.message("command buffer failed")
        }
        blit.fill(buffer: output, range: 0..<(count * 4), value: 0)
        blit.endEncoding()
        guard let encoder = commandBuffer.makeComputeCommandEncoder() else { throw HarnessError.message("encoder failed") }
        encoder.setComputePipelineState(pipeline)
        slots.withUnsafeBytes { encoder.setBytes($0.baseAddress!, length: $0.count, index: 0) }
        encoder.setBuffer(output, offset: 0, index: 1)
        var sizes = UInt32(count * 4)
        encoder.setBytes(&sizes, length: 4, index: 2)
        encoder.dispatchThreadgroups(
            MTLSize(width: (count + workgroupSize - 1) / workgroupSize, height: 1, depth: 1),
            threadsPerThreadgroup: MTLSize(width: workgroupSize, height: 1, depth: 1)
        )
        encoder.endEncoding()
        commandBuffer.commit()
        commandBuffer.waitUntilCompleted()
        if commandBuffer.status == .error {
            throw HarnessError.message(commandBuffer.error?.localizedDescription ?? "command buffer error")
        }
        gpuSeconds += commandBuffer.gpuEndTime - commandBuffer.gpuStartTime
        pixels.withUnsafeMutableBytes { raw in
            raw.baseAddress!.advanced(by: done * 4).copyMemory(from: output.contents(), byteCount: count * 4)
        }
        done += count
    }
    return (pixels, gpuSeconds * 1000)
}

func writePNG(path: String, rgba: [UInt8], width: Int, height: Int) throws {
    let data = Data(rgba) as CFData
    guard let provider = CGDataProvider(data: data),
          let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
          let image = CGImage(
              width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
              space: colorSpace, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
              provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
          ),
          let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)
    else { throw HarnessError.message("png encoding failed") }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw HarnessError.message("png write failed") }
}

let requestPath = CommandLine.arguments[1]
let request = try JSONDecoder().decode(RenderRequest.self, from: Data(contentsOf: URL(fileURLWithPath: requestPath)))
guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
    FileHandle.standardError.write("no Metal device\n".data(using: .utf8)!)
    exit(1)
}
let pipeline = try makePipeline(device: device, msl: request.msl)
var canvas = [UInt8](repeating: 0, count: request.width * request.height * 4)
var timings: [TileTiming] = []
var totalWall = 0.0
for frame in request.frames {
    let renderStart = Date()
    for tile in frame.tiles {
        let wallStart = Date()
        let (pixels, gpuMs) = try runTile(device: device, queue: queue, pipeline: pipeline, tile: tile, chunk: request.chunk)
        timings.append(TileTiming(key: tile.key, gpuMs: gpuMs, wallMs: Date().timeIntervalSince(wallStart) * 1000))
        pixels.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            canvas.withUnsafeMutableBytes { target in
                for row in 0..<tile.h {
                    let offset = ((tile.y0 + row) * request.width + tile.x0) * 4
                    target.baseAddress!.advanced(by: offset).copyMemory(from: bytes.baseAddress!.advanced(by: row * tile.w * 4), byteCount: tile.w * 4)
                }
            }
        }
    }
    totalWall += Date().timeIntervalSince(renderStart) * 1000
    try writePNG(path: frame.out, rgba: canvas, width: request.width, height: request.height)
}

var repeatIdentical: Bool? = nil
var chunkedIdentical: Bool? = nil
if request.verify, let probe = request.frames.first?.tiles.first {
    let (first, _) = try runTile(device: device, queue: queue, pipeline: pipeline, tile: probe, chunk: request.chunk)
    let (second, _) = try runTile(device: device, queue: queue, pipeline: pipeline, tile: probe, chunk: request.chunk)
    let (odd, _) = try runTile(device: device, queue: queue, pipeline: pipeline, tile: probe, chunk: 1000)
    repeatIdentical = first == second
    chunkedIdentical = first == odd
}

let report = RenderReport(
    device: device.name,
    tiles: timings,
    totalWallMs: totalWall,
    totalGpuMs: timings.reduce(0) { $0 + $1.gpuMs },
    repeatIdentical: repeatIdentical,
    chunkedIdentical: chunkedIdentical
)
let encoder = JSONEncoder()
encoder.outputFormatting = [.sortedKeys]
FileHandle.standardOutput.write(try encoder.encode(report))
FileHandle.standardOutput.write("\n".data(using: .utf8)!)
