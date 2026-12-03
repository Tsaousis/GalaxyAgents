import Foundation
import NightshiftCore

public struct LLMRequest: Sendable {
    public var system: String
    public var prompt: String
    public var maxOutputTokens: Int
    public var extractionFields: [String]?

    public init(system: String, prompt: String, maxOutputTokens: Int, extractionFields: [String]? = nil) {
        self.system = system
        self.prompt = prompt
        self.maxOutputTokens = maxOutputTokens
        self.extractionFields = extractionFields
    }
}

public struct LLMReply: Sendable {
    public var text: String
    public var tokensIn: Int
    public var tokensOut: Int
    public var seconds: Double
    public var decodeTokensPerSecond: Double?

    public init(text: String, tokensIn: Int, tokensOut: Int, seconds: Double, decodeTokensPerSecond: Double? = nil) {
        self.text = text
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.seconds = seconds
        self.decodeTokensPerSecond = decodeTokensPerSecond
    }

    public var tokensPerSecond: Double {
        if let decodeTokensPerSecond, decodeTokensPerSecond > 0 { return decodeTokensPerSecond }
        return seconds > 0 ? Double(tokensOut) / seconds : 0
    }
}

public protocol LLMEngine: Sendable {
    var modelName: String { get }
    var tier: LlmTier { get }
    var contextTokens: Int { get }
    var passageTokenBudget: Int { get }
    var parallelRequests: Int { get }
    func generate(_ request: LLMRequest, onPartial: (@Sendable (String) -> Void)?) async throws -> LLMReply
}

public enum LLMEngineError: Error, LocalizedError, Sendable {
    case unavailable(String)
    case generationFailed(String)
    case contextTooLarge(String)

    public var errorDescription: String? {
        switch self {
        case .unavailable(let detail): return "model unavailable: \(detail)"
        case .generationFailed(let detail): return "generation failed: \(detail)"
        case .contextTooLarge(let detail): return "prompt too large for model context: \(detail)"
        }
    }
}

enum TokenEstimate {
    static let charsPerToken = 3.3

    static func tokens(_ text: String) -> Int {
        Int((Double(text.count) / charsPerToken).rounded(.up))
    }

    static func chars(forTokens tokens: Int) -> Int {
        max(0, Int(Double(tokens) * charsPerToken))
    }
}

struct Stopwatch {
    let started = ContinuousClock.now

    var seconds: Double {
        let elapsed = ContinuousClock.now - started
        return Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
    }

    var milliseconds: Double { seconds * 1000 }
}
