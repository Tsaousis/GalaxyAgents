import Foundation
import FoundationModels
import NightshiftCore

final class AppleModelEngine: LLMEngine, @unchecked Sendable {
    let model: SystemLanguageModel
    let modelName: String
    let tier: LlmTier = .small
    let contextTokens: Int
    let parallelRequests = 1

    var passageTokenBudget: Int {
        min(1800, max(600, contextTokens - 1400))
    }

    private init(model: SystemLanguageModel, modelName: String, contextTokens: Int) {
        self.model = model
        self.modelName = modelName
        self.contextTokens = contextTokens
    }

    static func load(progress: @escaping @Sendable (String) -> Void) async -> AppleModelEngine? {
        let model = SystemLanguageModel(useCase: .general, guardrails: .permissiveContentTransformations)
        switch model.availability {
        case .available:
            break
        case .unavailable(let reason):
            progress(unavailableLine(reason))
            return nil
        }
        var name = "Apple on-device model"
        if #available(macOS 27.0, iOS 27.0, *) {
            name = "Apple \(model.variant.displayName)"
        }
        let engine = AppleModelEngine(model: model, modelName: name, contextTokens: model.contextSize)
        progress("loading \(name)")
        LanguageModelSession(model: model).prewarm()
        return engine
    }

    static func unavailableLine(_ reason: SystemLanguageModel.Availability.UnavailableReason) -> String {
        switch reason {
        case .deviceNotEligible: return "this device cannot run Apple Intelligence"
        case .appleIntelligenceNotEnabled: return "Apple Intelligence is turned off"
        case .modelNotReady: return "Apple Intelligence model is still downloading"
        @unknown default: return "Apple Intelligence is unavailable"
        }
    }

    func generate(_ request: LLMRequest, onPartial: (@Sendable (String) -> Void)?) async throws -> LLMReply {
        try Task.checkCancellation()
        let clock = Stopwatch()
        let session = LanguageModelSession(model: model, instructions: request.system)
        let options = GenerationOptions(samplingMode: .greedy, maximumResponseTokens: request.maxOutputTokens)
        do {
            if let fields = request.extractionFields {
                let schema = try GenerationSchema(root: Self.extractionSchema(fields: fields), dependencies: [])
                let stream = session.streamResponse(to: request.prompt, schema: schema, includeSchemaInPrompt: true, options: options)
                var last: LanguageModelSession.ResponseStream<GeneratedContent>.Snapshot?
                for try await snapshot in stream {
                    try Task.checkCancellation()
                    last = snapshot
                }
                guard let last else { throw LLMEngineError.generationFailed("empty response") }
                let text = last.rawContent.jsonString
                let usage = Self.usage(last, prompt: request.system + request.prompt, output: text)
                return LLMReply(text: text, tokensIn: usage.0, tokensOut: usage.1, seconds: clock.seconds)
            }
            let stream = session.streamResponse(to: request.prompt, options: options)
            var last: LanguageModelSession.ResponseStream<String>.Snapshot?
            for try await snapshot in stream {
                try Task.checkCancellation()
                last = snapshot
                onPartial?(snapshot.content)
            }
            guard let last else { throw LLMEngineError.generationFailed("empty response") }
            let text = last.content
            let usage = Self.usage(last, prompt: request.system + request.prompt, output: text)
            return LLMReply(text: text, tokensIn: usage.0, tokensOut: usage.1, seconds: clock.seconds)
        } catch let error as LanguageModelSession.GenerationError {
            if case .exceededContextWindowSize = error {
                throw LLMEngineError.contextTooLarge(error.localizedDescription)
            }
            throw LLMEngineError.generationFailed(error.localizedDescription)
        }
    }

    static func usage<C>(_ snapshot: LanguageModelSession.ResponseStream<C>.Snapshot, prompt: String, output: String) -> (Int, Int) {
        if #available(macOS 27.0, iOS 27.0, *) {
            let input = snapshot.usage.input.totalTokenCount
            let out = snapshot.usage.output.totalTokenCount
            if input > 0 || out > 0 { return (input, out) }
        }
        return (TokenEstimate.tokens(prompt), TokenEstimate.tokens(output))
    }

    static func extractionSchema(fields: [String]) -> DynamicGenerationSchema {
        let fieldProperties = fields.map { name in
            DynamicGenerationSchema.Property(
                name: name,
                schema: DynamicGenerationSchema(name: "Field_\(name)", properties: [
                    DynamicGenerationSchema.Property(
                        name: "quote",
                        description: "One short sentence copied exactly from the page that states the value, or empty",
                        schema: DynamicGenerationSchema(type: String.self)
                    ),
                    DynamicGenerationSchema.Property(
                        name: "value",
                        description: "The value as stated on the page, or empty if the page does not state it",
                        schema: DynamicGenerationSchema(type: String.self)
                    ),
                ])
            )
        }
        return DynamicGenerationSchema(name: "Extraction", properties: [
            DynamicGenerationSchema.Property(name: "fields", schema: DynamicGenerationSchema(name: "Fields", properties: fieldProperties)),
            DynamicGenerationSchema.Property(
                name: "summary",
                description: "One or two sentences answering the question from the page",
                schema: DynamicGenerationSchema(type: String.self)
            ),
        ])
    }
}
