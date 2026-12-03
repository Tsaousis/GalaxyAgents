import Foundation
import NightshiftCore

public struct LLMReadExecutor: JobExecutor {
    let engine: any LLMEngine

    init(engine: any LLMEngine) {
        self.engine = engine
    }

    public var kinds: Set<JobKind> { [.read] }

    public func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        guard case .read(let payload) = assignment.job else {
            throw LLMEngineError.generationFailed("expected a read job, got \(assignment.job.kind.rawValue)")
        }
        let clock = Stopwatch()
        let web = WebClient(context: context)
        context.progress("reading \(URLText.short(payload.url))")
        let page = try await web.fetch(payload.url, maxChars: max(200, payload.maxChars))
        try Task.checkCancellation()
        let fields = payload.fields
        guard !page.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            let result = try FindingBuilder.finding(fields: fields, claims: [:], evidence: [], summary: "The page returned no readable text.")
            return JobOutput(result: result, metrics: JobMetrics(ms: clock.milliseconds, tokensIn: 0, tokensOut: 0, webRequests: 1))
        }
        let reading = try await PageReader(engine: engine).read(page: page, requestedURL: payload.url, question: payload.question, fields: fields)
        try Task.checkCancellation()
        for name in fields where reading.claims[name] != nil {
            context.progress("found \(name)")
        }
        let ordered = fields.compactMap { reading.claims[$0] }
        let result = try FindingBuilder.finding(
            fields: fields,
            claims: reading.claims,
            evidence: FindingBuilder.evidence(for: ordered),
            summary: reading.summary
        )
        return JobOutput(
            result: result,
            metrics: JobMetrics(ms: clock.milliseconds, tokensIn: reading.tokensIn, tokensOut: reading.tokensOut, webRequests: 1)
        )
    }
}
