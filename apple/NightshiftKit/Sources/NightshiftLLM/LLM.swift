import Foundation
import NightshiftCore

public func makeLLMWorker(progress: @escaping @Sendable (String) -> Void) async -> WorkerModule? {
    guard let engine = await loadLLMEngine(progress: progress) else { return nil }
    progress("warming up \(engine.modelName)")
    guard let speed = await measureSpeed(engine, progress: progress) else { return nil }
    return llmWorkerModule(engine: engine, tokPerSec: speed, progress: progress)
}

public func loadLLMEngine(progress: @escaping @Sendable (String) -> Void) async -> (any LLMEngine)? {
    let override = ProcessInfo.processInfo.environment["NIGHTSHIFT_MODEL"].flatMap { $0.isEmpty ? nil : $0 }
    #if os(macOS)
    if let mirai = await MiraiEngine.load(identifiers: [override ?? MiraiEngine.macModel], tier: .medium, progress: progress) {
        return mirai
    }
    progress("falling back to the Apple on-device model")
    return await AppleModelEngine.load(progress: progress)
    #else
    if override == nil, let apple = await AppleModelEngine.load(progress: progress) {
        return apple
    }
    return await MiraiEngine.load(identifiers: override.map { [$0] } ?? MiraiEngine.mobileModels, tier: .small, progress: progress)
    #endif
}

public func loadAppleLLMEngine(progress: @escaping @Sendable (String) -> Void) async -> (any LLMEngine)? {
    await AppleModelEngine.load(progress: progress)
}

public func loadMiraiLLMEngine(identifier: String, tier: LlmTier, progress: @escaping @Sendable (String) -> Void) async -> (any LLMEngine)? {
    await MiraiEngine.load(identifiers: [identifier], tier: tier, progress: progress)
}

public func llmWorkerModule(engine: any LLMEngine, tokPerSec: Double, progress: @escaping @Sendable (String) -> Void) -> WorkerModule {
    var executors: [any JobExecutor] = [LLMReadExecutor(engine: engine)]
    if engine.tier == .medium {
        executors.append(LLMResearchExecutor(engine: engine))
    }
    let rounded = (tokPerSec * 10).rounded() / 10
    progress("\(engine.modelName) ready, \(Int(rounded.rounded())) tok/s")
    return WorkerModule(
        executors: executors,
        llm: LlmCaps(model: engine.modelName, tier: engine.tier, tokPerSec: rounded),
        measureLlm: {
            guard let speed = await measureSpeed(engine, progress: { _ in }), speed > 0 else { return nil }
            return LlmCaps(model: engine.modelName, tier: engine.tier, tokPerSec: (speed * 10).rounded() / 10)
        }
    )
}

public func measureSpeed(_ engine: any LLMEngine, progress: @escaping @Sendable (String) -> Void) async -> Double? {
    do {
        _ = try await engine.generate(
            LLMRequest(system: "Reply briefly.", prompt: "Say ready.", maxOutputTokens: 4),
            onPartial: nil
        )
        let reply = try await engine.generate(
            LLMRequest(
                system: "You write plain prose.",
                prompt: "Describe the polar night over a frozen harbor in four sentences.",
                maxOutputTokens: 64
            ),
            onPartial: nil
        )
        guard reply.tokensOut > 0 else {
            progress("\(engine.modelName) produced no tokens during warm-up")
            return nil
        }
        return reply.tokensPerSecond
    } catch {
        progress("\(engine.modelName) failed warm-up: \(error.localizedDescription)")
        return nil
    }
}
