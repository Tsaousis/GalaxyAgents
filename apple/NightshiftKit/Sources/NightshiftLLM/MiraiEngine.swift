import Foundation
import NightshiftCore
import Uzu

actor SerialGate {
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func acquire() async {
        if !busy {
            busy = true
            return
        }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        if waiters.isEmpty {
            busy = false
        } else {
            waiters.removeFirst().resume()
        }
    }
}

final class MiraiEngine: LLMEngine, @unchecked Sendable {
    static let macModel = "trymirai/Qwen3.5-4B-M"
    static let mobileModels = ["trymirai/Qwen3.5-2B-M", "trymirai/Qwen3.5-0.8B-M"]
    static let sessionContext: Int64 = 4096

    let engine: Engine
    let model: Model
    let session: ChatSession
    let modelName: String
    let tier: LlmTier
    let contextTokens = Int(MiraiEngine.sessionContext)
    let passageTokenBudget: Int
    let parallelRequests = 1
    private let gate = SerialGate()

    private init(engine: Engine, model: Model, session: ChatSession, modelName: String, tier: LlmTier, passageTokenBudget: Int) {
        self.engine = engine
        self.model = model
        self.session = session
        self.modelName = modelName
        self.tier = tier
        self.passageTokenBudget = passageTokenBudget
    }

    static func displayName(_ identifier: String) -> String {
        var name = identifier.split(separator: "/").last.map(String.init) ?? identifier
        if name.hasSuffix("-M") { name.removeLast(2) }
        return name
    }

    static func load(identifiers: [String], tier: LlmTier, progress: @escaping @Sendable (String) -> Void) async -> MiraiEngine? {
        do {
            var config = EngineConfig.create()
            #if os(iOS)
            if let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
                let base = support.appendingPathComponent("Mirai", isDirectory: true)
                try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                var mutable = base
                try? mutable.setResourceValues(values)
                config = config.withBasePath(basePath: base.path)
            }
            #endif
            let engine = try await Engine.create(config: config)
            var found: (String, Model)?
            for identifier in identifiers {
                if let model = try await engine.model(identifier: identifier) {
                    found = (identifier, model)
                    break
                }
            }
            guard let (identifier, model) = found else {
                progress("Mirai has no model for this device: \(identifiers.joined(separator: ", "))")
                return nil
            }
            let name = displayName(identifier)
            try await download(engine: engine, model: model, name: name, progress: progress)
            progress("loading \(name)")
            let session = try await engine.chat(model: model, config: ChatConfig.create().withContextLength(contextLength: .custom(length: sessionContext)))
            let budget = identifier.contains("0.8B") || identifier.contains("2B") ? 1500 : 1200
            return MiraiEngine(engine: engine, model: model, session: session, modelName: name, tier: tier, passageTokenBudget: budget)
        } catch {
            progress("Mirai failed to load: \(error.localizedDescription)")
            return nil
        }
    }

    static func download(engine: Engine, model: Model, name: String, progress: @escaping @Sendable (String) -> Void) async throws {
        if let state = await engine.downloadState(model: model), state.phase == .downloaded {
            return
        }
        var lastTenth = -1
        for try await update in try await engine.download(model: model).iterator() {
            if case .error(let message) = update.phase {
                throw LLMEngineError.unavailable("download of \(name) failed: \(message)")
            }
            guard update.totalBytes > 0, update.downloadedBytes < update.totalBytes else { continue }
            let tenth = Int(Double(update.downloadedBytes) / 1e8)
            if tenth != lastTenth {
                lastTenth = tenth
                progress(String(format: "downloading %@ %.1f of %.1f GB", name, Double(update.downloadedBytes) / 1e9, Double(update.totalBytes) / 1e9))
            }
        }
        if let state = await engine.downloadState(model: model), state.phase != .downloaded {
            throw LLMEngineError.unavailable("\(name) is not downloaded (\(state.phase))")
        }
    }

    static func jsonSchema(fields: [String]) -> String {
        let nullableString: [String: Any] = ["type": ["string", "null"]]
        let fieldSchema: [String: Any] = [
            "type": "object",
            "properties": ["quote": nullableString, "value": nullableString],
            "required": ["quote", "value"],
            "additionalProperties": false,
        ]
        var properties: [String: Any] = [:]
        for field in fields { properties[field] = fieldSchema }
        let root: [String: Any] = [
            "type": "object",
            "properties": [
                "fields": ["type": "object", "properties": properties, "required": fields, "additionalProperties": false],
                "summary": ["type": "string"],
            ],
            "required": ["fields", "summary"],
            "additionalProperties": false,
        ]
        let data = (try? JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    func generate(_ request: LLMRequest, onPartial: (@Sendable (String) -> Void)?) async throws -> LLMReply {
        try Task.checkCancellation()
        await gate.acquire()
        do {
            let reply = try await generateLocked(request, onPartial: onPartial)
            await gate.release()
            return reply
        } catch {
            await gate.release()
            throw error
        }
    }

    private func settle() async {
        for _ in 0..<400 {
            if Task.isCancelled { return }
            if await session.state() == .idle { return }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(25)) { continuation.resume() }
            }
        }
    }

    private func resetSession() async throws {
        await settle()
        try Task.checkCancellation()
        do {
            try await session.reset()
        } catch {
            await settle()
            try await session.reset()
        }
    }

    private func generateLocked(_ request: LLMRequest, onPartial: (@Sendable (String) -> Void)?) async throws -> LLMReply {
        try Task.checkCancellation()
        let clock = Stopwatch()
        try await resetSession()
        let messages = [
            ChatMessage.system().withText(text: request.system).withReasoningEffort(reasoningEffort: .disabled),
            ChatMessage.user().withText(text: request.prompt),
        ]
        var config = ChatReplyConfig.create()
            .withTokenLimit(tokenLimit: UInt32(max(1, request.maxOutputTokens)))
            .withSamplingMethod(samplingMethod: .greedy)
        if let fields = request.extractionFields {
            config = config.withGrammar(grammar: .jsonSchema(schema: Self.jsonSchema(fields: fields)))
        }
        var finalReply: ChatReply?
        var streamError: String?
        let stream = await session.replyWithStream(input: messages, config: config)
        for try await chunk in stream.iterator() {
            try Task.checkCancellation()
            switch chunk {
            case .replies(let replies):
                guard let reply = replies.last else { continue }
                finalReply = reply
                if let onPartial { onPartial(reply.message.text() ?? "") }
            case .error(let error):
                streamError = "\(error)"
            case .toolResults:
                break
            }
        }
        try Task.checkCancellation()
        guard let reply = finalReply else {
            throw LLMEngineError.generationFailed(streamError ?? "no reply from \(modelName)")
        }
        let text = reply.message.text() ?? ""
        let stats = reply.stats
        let tokensIn = stats.tokensCountInput.map(Int.init) ?? TokenEstimate.tokens(request.system + request.prompt)
        let tokensOut = stats.tokensCountOutput.map(Int.init) ?? TokenEstimate.tokens(text)
        return LLMReply(
            text: text,
            tokensIn: tokensIn,
            tokensOut: tokensOut,
            seconds: clock.seconds,
            decodeTokensPerSecond: stats.generateTokensPerSecond
        )
    }
}
