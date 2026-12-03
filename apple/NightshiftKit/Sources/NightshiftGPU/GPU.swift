import Foundation
import Metal
import NightshiftCore

public func makeGPUWorker() async -> WorkerModule? {
    guard let device = MTLCreateSystemDefaultDevice(), let runner = MetalKernelRunner(device: device) else { return nil }
    let score = (try? await runner.measureScore()) ?? 0
    let name = device.name
    return WorkerModule(
        executors: [GPUJobExecutor(runner: runner)],
        gpu: GpuCaps(name: name, score: score),
        measureGpu: {
            guard let score = try? await runner.measureScore(), score > 0 else { return nil }
            return GpuCaps(name: name, score: score)
        }
    )
}

public struct GPUJobExecutor: JobExecutor {
    public let runner: MetalKernelRunner

    public init(runner: MetalKernelRunner) {
        self.runner = runner
    }

    public var kinds: Set<JobKind> { [.gpu] }

    public func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        guard case .gpu(let payload) = assignment.job else {
            throw GPUJobError.invalidPayload("expected a gpu job, got \(assignment.job.kind.rawValue)")
        }
        let started = ContinuousClock.now
        let result = try await runner.run(payload, progress: context.progress)
        let elapsed = ContinuousClock.now - started
        let ms = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
        return JobOutput(result: try JSONValue.encoding(result), metrics: JobMetrics(ms: ms))
    }
}

public enum GPUJobError: Error, LocalizedError, Sendable {
    case missingMetalSource
    case invalidPayload(String)
    case compileFailed(String)
    case executionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .missingMetalSource: return "gpu payload has no msl translation"
        case .invalidPayload(let detail): return "invalid gpu payload: \(detail)"
        case .compileFailed(let detail): return "metal compile failed: \(detail)"
        case .executionFailed(let detail): return "gpu execution failed: \(detail)"
        }
    }
}
