import Foundation
import NightshiftCore

struct EchoFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct EchoGPUExecutor: JobExecutor {
    let kinds: Set<JobKind> = [.gpu]

    func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        guard case .gpu(let payload) = assignment.job else { throw EchoFailure(message: "not a gpu job") }
        context.progress("echo kernel · n \(payload.n) · \(payload.words) words")
        let result: GpuResult
        switch payload.reduce {
        case .sum:
            result = GpuResult(sum: Array(repeating: Double(payload.n), count: payload.words))
        case .concat:
            result = GpuResult(b64: Data(count: payload.n * payload.words * 4).base64EncodedString())
        }
        return JobOutput(result: try JSONValue.encoding(result), metrics: JobMetrics(ms: 0))
    }
}

struct EchoReadExecutor: JobExecutor {
    let kinds: Set<JobKind> = [.read, .research]

    func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        let web = WebClient(context: context)
        let started = Date()
        var requests = 0
        var pages: [WebPage] = []
        var fields: [String] = []
        switch assignment.job {
        case .read(let payload):
            fields = payload.fields
            context.progress("fetching \(Self.host(payload.url))")
            pages.append(try await web.fetch(payload.url, maxChars: payload.maxChars))
            requests += 1
        case .research(let payload):
            fields = payload.fields
            let query = payload.queries.first ?? payload.question
            context.progress("searching \(query)")
            let results = try await web.search(query, limit: 5)
            requests += 1
            for result in results.prefix(max(1, min(payload.maxPages, 2))) {
                try Task.checkCancellation()
                context.progress("reading \(Self.host(result.url))")
                requests += 1
                if let page = try? await web.fetch(result.url, maxChars: 8000), !page.text.isEmpty {
                    pages.append(page)
                }
            }
        case .gpu:
            throw EchoFailure(message: "not a web job")
        }
        guard let page = pages.first(where: { Self.quote(in: $0.text) != nil }), let quote = Self.quote(in: page.text) else {
            throw EchoFailure(message: "no quotable text on \(pages.count) page(s)")
        }
        var values: [String: String?] = [:]
        for field in fields { values[field] = .some(nil) }
        let finding = Finding(fields: values, summary: "echo of \(page.title.isEmpty ? Self.host(page.url) : page.title)", evidence: [Evidence(url: page.url, quote: quote)])
        return JobOutput(result: try JSONValue.encoding(finding), metrics: JobMetrics(ms: Date().timeIntervalSince(started) * 1000, webRequests: requests))
    }

    static func host(_ url: String) -> String {
        URL(string: url)?.host() ?? url
    }

    static func quote(in text: String) -> String? {
        let lines = text.split(whereSeparator: \.isNewline)
        guard let line = lines.max(by: { $0.count < $1.count }) else { return nil }
        var words: [Range<String.Index>] = []
        var start: String.Index?
        var index = line.startIndex
        while index < line.endIndex {
            if line[index].isWhitespace {
                if let s = start { words.append(s..<index); start = nil }
            } else if start == nil {
                start = index
            }
            index = line.index(after: index)
        }
        if let s = start { words.append(s..<line.endIndex) }
        guard let first = words.first else { return nil }
        var end = first.upperBound
        for word in words {
            end = word.upperBound
            if line.distance(from: first.lowerBound, to: end) >= 80 { break }
        }
        let span = String(line[first.lowerBound..<end])
        return span.count >= 20 ? span : nil
    }
}
