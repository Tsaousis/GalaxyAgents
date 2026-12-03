import CoreGraphics
import Foundation
import Metal
import QuartzCore
import simd

struct SkyUniforms {
    var viewport: SIMD4<Float>
    var pole: SIMD4<Float>
    var aurora: SIMD4<Float>
    var tone: SIMD4<Float>
    var camera: SIMD4<Float>
    var extra: SIMD4<Float>
}

struct SpriteInstance {
    var posExtent: SIMD4<Float>
    var colorSigma: SIMD4<Float>
    var shape: SIMD4<Float>
    var spike: SIMD4<Float>
}

struct ArcInstance {
    var ends: SIMD4<Float>
    var control: SIMD4<Float>
    var color: SIMD4<Float>
    var shape: SIMD4<Float>
}

public enum SkyRendererError: Error, CustomStringConvertible {
    case noDevice
    case shader(String)
    case resource(String)

    public var description: String {
        switch self {
        case .noDevice: return "no Metal device"
        case .shader(let message): return "shader: \(message)"
        case .resource(let message): return "resource: \(message)"
        }
    }
}

struct NodeVisual {
    var kind: SkyNodeKind
    var isSelf: Bool
    var presence: Float
    var online: Float
    var activity: Float
    var seed: Float
}

final class SkyRenderer {
    static let fieldWidth = 8192
    static let fieldRows = 4
    static let hdrFormat = MTLPixelFormat.rgba16Float

    let device: MTLDevice
    let queue: MTLCommandQueue
    private let fieldPipeline: MTLRenderPipelineState
    private let auroraPipeline: MTLRenderPipelineState
    private let skyPipeline: MTLRenderPipelineState
    private let arcPipeline: MTLRenderPipelineState
    private let spritePipeline: MTLRenderPipelineState
    private let library: MTLLibrary
    private var finishPipelines: [UInt: MTLRenderPipelineState] = [:]
    private let fieldTexture: MTLTexture
    private var auroraTexture: MTLTexture?
    private var hdrTexture: MTLTexture?

    var auroraFraction: Float = 1
    var auroraSteps = 32
    var adaptive = false
    var auroraFractionNeedsDefault = true
    private var gpuTimes: [Double] = []
    private let gpuLock = NSLock()
    private var framesSinceAdapt = 0

    private(set) var scene = SkyScene()
    private var visuals: [String: NodeVisual] = [:]
    private var energy: Float = 0
    private var thinking: Float = 0
    private var headroom: Float = 1
    private var lastTime: Double?
    private var frameIndex: UInt32 = 0
    private var layoutKey: (CGSize, [String])?
    private var layoutPositions: [String: CGPoint] = [:]
    private var rememberedPositions: [String: CGPoint] = [:]
    private var settled = false

    init(device: MTLDevice) throws {
        self.device = device
        guard let queue = device.makeCommandQueue() else { throw SkyRendererError.resource("command queue") }
        self.queue = queue
        let lib: MTLLibrary
        do {
            lib = try device.makeLibrary(source: SkyShaderSource.text, options: nil)
        } catch {
            throw SkyRendererError.shader("\(error)")
        }
        library = lib
        func function(_ name: String) throws -> MTLFunction {
            guard let f = lib.makeFunction(name: name) else { throw SkyRendererError.shader("missing \(name)") }
            return f
        }
        func pipeline(_ vertex: String, _ fragment: String, _ format: MTLPixelFormat, additive: Bool) throws -> MTLRenderPipelineState {
            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.vertexFunction = try function(vertex)
            descriptor.fragmentFunction = try function(fragment)
            descriptor.colorAttachments[0].pixelFormat = format
            if additive {
                let attachment = descriptor.colorAttachments[0]!
                attachment.isBlendingEnabled = true
                attachment.rgbBlendOperation = .add
                attachment.alphaBlendOperation = .add
                attachment.sourceRGBBlendFactor = .one
                attachment.destinationRGBBlendFactor = .one
                attachment.sourceAlphaBlendFactor = .zero
                attachment.destinationAlphaBlendFactor = .one
            }
            return try device.makeRenderPipelineState(descriptor: descriptor)
        }
        fieldPipeline = try pipeline("fullscreenVertex", "fieldFragment", .rgba16Float, additive: false)
        auroraPipeline = try pipeline("fullscreenVertex", "auroraFragment", .rgba16Float, additive: false)
        skyPipeline = try pipeline("fullscreenVertex", "skyFragment", Self.hdrFormat, additive: false)
        arcPipeline = try pipeline("arcVertex", "arcFragment", Self.hdrFormat, additive: true)
        spritePipeline = try pipeline("spriteVertex", "spriteFragment", Self.hdrFormat, additive: true)
        let fieldDescriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: Self.fieldWidth, height: Self.fieldRows, mipmapped: false)
        fieldDescriptor.usage = [.renderTarget, .shaderRead]
        fieldDescriptor.storageMode = .private
        guard let field = device.makeTexture(descriptor: fieldDescriptor) else { throw SkyRendererError.resource("field texture") }
        fieldTexture = field
    }

    func finishPipeline(for format: MTLPixelFormat) throws -> MTLRenderPipelineState {
        if let existing = finishPipelines[format.rawValue] { return existing }
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "fullscreenVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "finishFragment")
        descriptor.colorAttachments[0].pixelFormat = format
        let state = try device.makeRenderPipelineState(descriptor: descriptor)
        finishPipelines[format.rawValue] = state
        return state
    }

    func setScene(_ newScene: SkyScene) {
        scene = newScene
    }

    func settle() {
        settled = true
    }

    private func ease(_ value: inout Float, to target: Float, dt: Float, tau: Float) {
        value += (target - value) * (1 - exp(-dt / max(tau, 1e-3)))
    }

    private func advance(time: Double) {
        let dt = Float(min(max(time - (lastTime ?? time), 0), 0.25))
        lastTime = time
        let snap = settled
        settled = false
        var present = Set<String>()
        for node in scene.nodes {
            present.insert(node.id)
            let targetOnline: Float = node.online ? 1 : 0
            let targetActivity = max(0, min(1, node.activity))
            if var v = visuals[node.id] {
                v.kind = node.kind
                v.isSelf = node.isSelf
                if snap {
                    v.presence = 1
                    v.online = targetOnline
                    v.activity = targetActivity
                } else {
                    ease(&v.presence, to: 1, dt: dt, tau: 0.45)
                    ease(&v.online, to: targetOnline, dt: dt, tau: 0.9)
                    ease(&v.activity, to: targetActivity, dt: dt, tau: 0.6)
                }
                visuals[node.id] = v
            } else {
                let seed = Float(SkyLayout.stableHash(node.id) % 10_000) / 10_000
                visuals[node.id] = NodeVisual(kind: node.kind, isSelf: node.isSelf, presence: snap ? 1 : 0, online: targetOnline, activity: targetActivity, seed: seed)
            }
        }
        for (id, var v) in visuals where !present.contains(id) {
            if snap {
                visuals[id] = nil
                continue
            }
            ease(&v.presence, to: 0, dt: dt, tau: 0.8)
            if v.presence < 0.002 {
                visuals[id] = nil
            } else {
                visuals[id] = v
            }
        }
        let targetEnergy = max(0, min(1, scene.energy))
        let targetThinking: Float = scene.thinking ? 1 : 0
        if snap {
            energy = targetEnergy
            thinking = targetThinking
        } else {
            ease(&energy, to: targetEnergy, dt: dt, tau: 2.2)
            ease(&thinking, to: targetThinking, dt: dt, tau: 1.0)
        }
    }

    private func positionsInPoints(size: CGSize) -> [String: CGPoint] {
        let ids = scene.nodes.map(\.id).sorted()
        if let key = layoutKey, key.0 == size, key.1 == ids {
            return layoutPositions
        }
        layoutPositions = SkyLayout.positions(for: scene.nodes, in: size)
        layoutKey = (size, ids)
        for (id, point) in layoutPositions {
            rememberedPositions[id] = point
        }
        return layoutPositions
    }

    private func ensureTargets(width: Int, height: Int) throws {
        if hdrTexture?.width != width || hdrTexture?.height != height {
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: Self.hdrFormat, width: width, height: height, mipmapped: false)
            descriptor.usage = [.renderTarget, .shaderRead]
            descriptor.storageMode = .private
            guard let texture = device.makeTexture(descriptor: descriptor) else { throw SkyRendererError.resource("hdr texture") }
            hdrTexture = texture
        }
        let aw = max(16, Int((Float(width) * auroraFraction).rounded()))
        let ah = max(16, Int((Float(height) * auroraFraction).rounded()))
        if auroraTexture?.width != aw || auroraTexture?.height != ah {
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: aw, height: ah, mipmapped: false)
            descriptor.usage = [.renderTarget, .shaderRead]
            descriptor.storageMode = .private
            guard let texture = device.makeTexture(descriptor: descriptor) else { throw SkyRendererError.resource("aurora texture") }
            auroraTexture = texture
        }
    }

    func noteGPUTime(_ seconds: Double) {
        gpuLock.lock()
        gpuTimes.append(seconds)
        if gpuTimes.count > 60 { gpuTimes.removeFirst(gpuTimes.count - 60) }
        gpuLock.unlock()
    }

    private func adaptQuality() {
        guard adaptive else { return }
        framesSinceAdapt += 1
        guard framesSinceAdapt >= 45 else { return }
        gpuLock.lock()
        let samples = gpuTimes
        gpuTimes.removeAll()
        gpuLock.unlock()
        guard samples.count >= 20 else { return }
        framesSinceAdapt = 0
        let sorted = samples.sorted()
        let typical = sorted[sorted.count * 3 / 4]
        let levels: [Float] = [0.25, 0.3, 0.36, 0.42, 0.5, 0.62, 0.75, 0.88, 1.0]
        let index = levels.firstIndex(where: { $0 >= auroraFraction - 0.001 }) ?? levels.count - 1
        if typical > 0.0115, index > 0 {
            auroraFraction = levels[index - 1]
            auroraSteps = max(24, auroraSteps - 4)
        } else if typical < 0.0065, index < levels.count - 1 {
            auroraFraction = levels[index + 1]
            auroraSteps = min(36, auroraSteps + 4)
        }
    }

    static func defaultAuroraFraction(scale: Float) -> Float {
        min(1, max(0.34, 1.5 / max(scale, 1)))
    }

    static func budgetAuroraFraction(width: Int, height: Int) -> Float {
        #if os(iOS)
        let budget: Float = 330_000
        #else
        let budget: Float = 560_000
        #endif
        let pixels = Float(max(width * height, 1))
        return min(1, max(0.25, (budget / pixels).squareRoot()))
    }

    func encodeFrame(commandBuffer: MTLCommandBuffer, target: MTLTexture, scale: Float, time: Double, now: Date, headroom targetHeadroom: Float, linearOutput: Bool) throws {
        adaptQuality()
        advance(time: time)
        let width = target.width
        let height = target.height
        try ensureTargets(width: width, height: height)
        guard let hdr = hdrTexture, let aurora = auroraTexture else { return }
        let w = Float(width)
        let h = Float(height)
        let pointSize = CGSize(width: CGFloat(w / scale), height: CGFloat(h / scale))
        let portrait = h > w
        let tanHalf: Float = portrait ? 0.9 : 0.62
        let horizonPoints = Float(SkyLayout.horizon(in: pointSize, style: .photographic))
        let horizonPx = horizonPoints * scale
        let horizonNdc = 1 - 2 * (horizonPx / h)
        let pitch = atan(-horizonNdc * tanHalf)
        let originPoints = SkyLayout.origin(in: pointSize)
        let pole = SIMD2<Float>(Float(originPoints.x) * scale, Float(originPoints.y) * scale)
        if settled { headroom = targetHeadroom } else { headroom += (targetHeadroom - headroom) * 0.08 }
        frameIndex &+= 1
        let rotation = Float((time * 0.0045).truncatingRemainder(dividingBy: Double.pi * 2))
        let presence = max(0, min(1, (energy - 0.03) / 0.52))
        let surge = max(0, min(1, (energy - 0.3) / 0.7))
        let exposure = 1 + 5 * pow(surge * surge * (3 - 2 * surge), 1.5)
        let auroraGain = (0.03 + 0.97 * presence * presence * (3 - 2 * presence)) * exposure
        var uniforms = SkyUniforms(
            viewport: SIMD4(w, h, scale, Float(time.truncatingRemainder(dividingBy: 10_000))),
            pole: SIMD4(pole.x, pole.y, rotation, thinking),
            aurora: SIMD4(energy, Float(auroraSteps), 0.026 * auroraGain, horizonPx),
            tone: SIMD4(1.0, min(max(headroom, 1), 6), Float(frameIndex % 64), linearOutput ? 1 : 0),
            camera: SIMD4(tanHalf, pitch, Float(aurora.width), Float(aurora.height)),
            extra: SIMD4(0, Float(Self.fieldWidth), 0.6, 0.0008 + 0.014 * energy * energy)
        )

        let fieldPass = MTLRenderPassDescriptor()
        fieldPass.colorAttachments[0].texture = fieldTexture
        fieldPass.colorAttachments[0].loadAction = .dontCare
        fieldPass.colorAttachments[0].storeAction = .store
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: fieldPass) {
            encoder.setRenderPipelineState(fieldPipeline)
            encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
        }

        let auroraPass = MTLRenderPassDescriptor()
        auroraPass.colorAttachments[0].texture = aurora
        auroraPass.colorAttachments[0].loadAction = .dontCare
        auroraPass.colorAttachments[0].storeAction = .store
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: auroraPass) {
            encoder.setRenderPipelineState(auroraPipeline)
            encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
            encoder.setFragmentTexture(fieldTexture, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
        }

        let (sprites, arcs) = buildLights(pointSize: pointSize, scale: scale, pole: pole, time: time, now: now)

        let skyPass = MTLRenderPassDescriptor()
        skyPass.colorAttachments[0].texture = hdr
        skyPass.colorAttachments[0].loadAction = .dontCare
        skyPass.colorAttachments[0].storeAction = .store
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: skyPass) {
            encoder.setRenderPipelineState(skyPipeline)
            encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
            encoder.setFragmentTexture(aurora, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            if !arcs.isEmpty, let buffer = device.makeBuffer(bytes: arcs, length: MemoryLayout<ArcInstance>.stride * arcs.count, options: .storageModeShared) {
                encoder.setRenderPipelineState(arcPipeline)
                encoder.setVertexBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
                encoder.setVertexBuffer(buffer, offset: 0, index: 1)
                encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
                encoder.setFragmentBuffer(buffer, offset: 0, index: 1)
                encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 2 * (48 + 1), instanceCount: arcs.count)
            }
            if !sprites.isEmpty, let buffer = device.makeBuffer(bytes: sprites, length: MemoryLayout<SpriteInstance>.stride * sprites.count, options: .storageModeShared) {
                encoder.setRenderPipelineState(spritePipeline)
                encoder.setVertexBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
                encoder.setVertexBuffer(buffer, offset: 0, index: 1)
                encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
                encoder.setFragmentBuffer(buffer, offset: 0, index: 1)
                encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: sprites.count)
            }
            encoder.endEncoding()
        }

        let finishPass = MTLRenderPassDescriptor()
        finishPass.colorAttachments[0].texture = target
        finishPass.colorAttachments[0].loadAction = .dontCare
        finishPass.colorAttachments[0].storeAction = .store
        let finish = try finishPipeline(for: target.pixelFormat)
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: finishPass) {
            encoder.setRenderPipelineState(finish)
            encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SkyUniforms>.stride, index: 0)
            encoder.setFragmentTexture(hdr, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
        }
    }

    private static func hash01(_ value: UInt64) -> Float {
        var state = value
        return Float(SkyLayout.splitMix(&state) % 1_000_000) / 1_000_000
    }

    private static func smoothNoise(_ x: Float, seed: Float) -> Float {
        let i = floor(x)
        let f = x - i
        let u = f * f * (3 - 2 * f)
        let a = hash01(UInt64(bitPattern: Int64(i)) &* 0x9E37_79B9 &+ UInt64(seed * 100_000))
        let b = hash01(UInt64(bitPattern: Int64(i + 1)) &* 0x9E37_79B9 &+ UInt64(seed * 100_000))
        return (a + (b - a) * u) * 2 - 1
    }

    static func blackbody(_ temperature: Float) -> SIMD3<Float> {
        func planck(_ lambda: Float, _ t: Float) -> Float {
            1 / (pow(lambda, 5) * (exp(14388 / (lambda * t)) - 1))
        }
        let lambdas: [Float] = [0.610, 0.550, 0.465]
        let c = SIMD3<Float>(
            planck(lambdas[0], temperature) / planck(lambdas[0], 6500),
            planck(lambdas[1], temperature) / planck(lambdas[1], 6500),
            planck(lambdas[2], temperature) / planck(lambdas[2], 6500)
        )
        let luminance = 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z
        return c / luminance
    }

    private func sprite(at p: SIMD2<Float>, color: SIMD3<Float>, sigma: Float, halo: Float, haloRadius: Float, spike: Float, spikeLength: Float, scale: Float, angle: Float = 0.21, dispersion: Float = 0.06) -> SpriteInstance {
        let extent = max(spikeLength * 1.02, haloRadius * 9, sigma * 5, 4)
        return SpriteInstance(
            posExtent: SIMD4(p.x, p.y, extent, 0),
            colorSigma: SIMD4(color.x, color.y, color.z, sigma),
            shape: SIMD4(halo, haloRadius, spike, max(spikeLength, 1)),
            spike: SIMD4(angle, dispersion, max(0.5 * scale, 0.62), 0)
        )
    }

    private func buildLights(pointSize: CGSize, scale: Float, pole: SIMD2<Float>, time: Double, now: Date) -> ([SpriteInstance], [ArcInstance]) {
        let layout = positionsInPoints(size: pointSize)
        func pixel(_ id: String) -> SIMD2<Float>? {
            guard let point = layout[id] ?? rememberedPositions[id] else { return nil }
            return SIMD2(Float(point.x) * scale, Float(point.y) * scale)
        }
        var sprites: [SpriteInstance] = []
        var arcs: [ArcInstance] = []
        let t = Float(time.truncatingRemainder(dividingBy: 10_000))
        var poleBoost: Float = 0

        for (id, v) in visuals.sorted(by: { $0.key < $1.key }) {
            guard let p = pixel(id) else { continue }
            var temperature: Float
            var gain: Float
            switch v.kind {
            case .mac:
                temperature = 6400
                gain = 1.0
            case .ipad:
                temperature = 7600
                gain = 0.85
            case .iphone:
                temperature = 9200
                gain = 0.74
            case .web:
                temperature = 5600
                gain = 0.6
            case .cloud:
                temperature = 5200
                gain = 1.0
            }
            if v.isSelf {
                temperature = 4100
                gain *= 1.15
            }
            let active = gain * (0.6 + 0.8 * v.activity)
            let ember: Float = 0.045
            let brightness = (ember + (active - ember) * v.online) * v.presence
            let emberTemperature: Float = 1900
            let kelvin = emberTemperature + (temperature - emberTemperature) * min(1, v.online * 1.2)
            let twinkleAmount = (0.05 + 0.26 * v.activity) * v.online
            let twinkle = 1 + twinkleAmount * (0.65 * Self.smoothNoise(t * 3.1 + v.seed * 97, seed: v.seed) + 0.35 * Self.smoothNoise(t * 7.3 + v.seed * 31, seed: v.seed + 0.5))
            let color = Self.blackbody(kelvin) * brightness * twinkle * 2.4
            if v.kind == .cloud {
                let planet = (0.06 + (0.85 + 0.35 * v.activity - 0.06) * v.online) * v.presence
                let planetColor = Self.blackbody(emberTemperature + (5200 - emberTemperature) * min(1, v.online * 1.2)) * SIMD3(1.0, 0.97, 0.9) * planet * 2.2
                sprites.append(sprite(at: p, color: planetColor, sigma: 1.55 * scale, halo: 0.035, haloRadius: 3.4 * scale, spike: 0, spikeLength: 0, scale: scale))
                continue
            }
            let spikeStrength = 0.22 * v.online * v.presence * (0.4 + 0.6 * v.activity)
            let spikeLength = (12 + 26 * v.activity) * gain * scale
            sprites.append(sprite(at: p, color: color, sigma: 0.85 * scale, halo: 0.07, haloRadius: 2.6 * scale, spike: spikeStrength, spikeLength: spikeLength, scale: scale))
        }

        for pulse in scene.pulses {
            let age = Float(now.timeIntervalSince(pulse.at))
            guard age >= 0, age < 2.6, let p = pixel(pulse.nodeId) else { continue }
            let seed = Self.hash01(SkyLayout.stableHash(pulse.id))
            switch pulse.kind {
            case .assigned:
                let travel: Float = 0.85
                let life: Float = 1.5
                guard age < life else { continue }
                let head = min(age / travel, 1)
                let eased = 1 - (1 - head) * (1 - head)
                let fade = age < travel ? 1 : max(0, 1 - (age - travel) / (life - travel))
                let color = Self.blackbody(9500) * 0.22
                arcs.append(arc(pole: pole, star: p, outbound: true, head: eased, color: color * fade, glow: 0, scale: scale, trailPoints: 24, seed: seed))
                if age < travel {
                    let hp = arcPoint(pole: pole, star: p, s: eased, outbound: true, seed: seed)
                    sprites.append(sprite(at: hp, color: color * 6.0, sigma: 0.7 * scale, halo: 0.04, haloRadius: 2 * scale, spike: 0, spikeLength: 0, scale: scale))
                } else {
                    let k = (age - travel) / 0.35
                    let arrival = exp(-k) * 0.9
                    sprites.append(sprite(at: p, color: Self.blackbody(9000) * arrival, sigma: 1.0 * scale, halo: 0.08, haloRadius: 3 * scale, spike: 0, spikeLength: 0, scale: scale))
                }
            case .accepted:
                let travel: Float = 0.8
                let life: Float = 1.0
                guard age < life else { continue }
                let flare = exp(-age / 0.16) * min(1, age / 0.03)
                if flare > 0.003 {
                    sprites.append(sprite(at: p, color: SIMD3(1, 1, 1) * flare * 9, sigma: 0.85 * scale, halo: 0.06, haloRadius: 2.6 * scale, spike: 0.45, spikeLength: 44 * scale, scale: scale, dispersion: 0.04))
                }
                let head = min(age / travel, 1)
                let eased = head * head
                let fade = age < travel ? 1 : max(0, 1 - (age - travel) / (life - travel))
                let color = SIMD3<Float>(1, 1, 1) * 0.6
                arcs.append(arc(pole: pole, star: p, outbound: false, head: eased, color: color * fade, glow: 0, scale: scale, trailPoints: 34, seed: seed))
                if age < travel {
                    let hp = arcPoint(pole: pole, star: p, s: eased, outbound: false, seed: seed)
                    sprites.append(sprite(at: hp, color: color * 4.5, sigma: 0.7 * scale, halo: 0.05, haloRadius: 2 * scale, spike: 0, spikeLength: 0, scale: scale))
                } else {
                    poleBoost += exp(-(age - travel) / 0.25) * 0.5
                }
            case .rejected:
                let life: Float = 1.3
                guard age < life else { continue }
                let rise = min(1, age / 0.08)
                let level = rise * exp(-age / 0.42)
                sprites.append(sprite(at: p, color: SIMD3(1.0, 0.16, 0.06) * level * 1.6, sigma: 1.3 * scale, halo: 0.16, haloRadius: 3.8 * scale, spike: 0, spikeLength: 0, scale: scale))
            case .paid:
                let life: Float = 0.8
                guard age < life else { continue }
                let level = min(1, age / 0.06) * exp(-age / 0.22)
                sprites.append(sprite(at: p, color: Self.blackbody(3500) * level * 1.4, sigma: 1.0 * scale, halo: 0.04, haloRadius: 2.2 * scale, spike: 0, spikeLength: 0, scale: scale))
            case .joined:
                let life: Float = 2.4
                guard age < life else { continue }
                let level = age < 0.14 ? age / 0.14 : exp(-(age - 0.14) / 0.55)
                sprites.append(sprite(at: p, color: Self.blackbody(8000) * level * 6, sigma: 0.9 * scale, halo: 0.07, haloRadius: 3 * scale, spike: 0.8, spikeLength: 70 * scale * (0.4 + 0.6 * min(1, age / 0.3)), scale: scale))
            case .left:
                let life: Float = 2.4
                guard age < life else { continue }
                let level = exp(-age / 0.8) * 0.5
                sprites.append(sprite(at: p, color: Self.blackbody(2200) * level, sigma: 1.1 * scale, halo: 0.1, haloRadius: 3 * scale, spike: 0, spikeLength: 0, scale: scale))
            }
        }

        if arcs.count > 6 {
            let dim = (6 / Float(arcs.count)).squareRoot()
            for i in arcs.indices {
                arcs[i].color *= dim
            }
        }

        let breath = thinking * 0.3 * (0.5 + 0.5 * sin(t * 2 * .pi / 3.4))
        let poleLevel: Float = 1.6 * (1 + breath + min(poleBoost, 1.2))
        sprites.append(sprite(at: pole, color: Self.blackbody(8800) * poleLevel, sigma: 0.85 * scale, halo: 0.06, haloRadius: 2.6 * scale, spike: 0.3, spikeLength: 34 * scale, scale: scale))
        return (sprites, arcs)
    }

    private func control(pole: SIMD2<Float>, star: SIMD2<Float>, seed: Float) -> SIMD2<Float> {
        let mid = (pole + star) * 0.5
        let d = star - pole
        let length = simd_length(d)
        guard length > 1 else { return mid }
        let normal = SIMD2<Float>(-d.y, d.x) / length
        let side: Float = abs(d.x) > 6 ? (d.x < 0 ? 1 : -1) : (seed > 0.5 ? 1 : -1)
        return mid + normal * side * length * 0.07
    }

    private func arcPoint(pole: SIMD2<Float>, star: SIMD2<Float>, s: Float, outbound: Bool, seed: Float) -> SIMD2<Float> {
        let c = control(pole: pole, star: star, seed: seed)
        let a = outbound ? pole : star
        let b = outbound ? star : pole
        let one = 1 - s
        return one * one * a + 2 * one * s * c + s * s * b
    }

    private func arc(pole: SIMD2<Float>, star: SIMD2<Float>, outbound: Bool, head: Float, color: SIMD3<Float>, glow: Float, scale: Float, trailPoints: Float, seed: Float) -> ArcInstance {
        let c = control(pole: pole, star: star, seed: seed)
        let a = outbound ? pole : star
        let b = outbound ? star : pole
        let length = max(simd_length(b - a), 1)
        let trail = max(trailPoints * scale / length, 0.02)
        let poleFade = min(0.7, 110 * scale / length)
        let starFade = min(0.5, 6 * scale / length)
        return ArcInstance(
            ends: SIMD4(a.x, a.y, b.x, b.y),
            control: SIMD4(c.x, c.y, head, trail),
            color: SIMD4(color.x, color.y, color.z, glow),
            shape: SIMD4(1.8 * max(scale, 1), max(0.45 * scale, 0.6), outbound ? poleFade : starFade, outbound ? starFade : poleFade)
        )
    }

}
