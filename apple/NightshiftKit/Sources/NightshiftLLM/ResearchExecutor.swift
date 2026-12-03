import Foundation
import NightshiftCore

public struct LLMResearchExecutor: JobExecutor {
    let engine: any LLMEngine
    static let maxQueries = 3
    static let maxPagesCap = 4
    static let fetchChars = 12000
    static let readingBudgetSeconds = 30.0

    init(engine: any LLMEngine) {
        self.engine = engine
    }

    public var kinds: Set<JobKind> { [.research] }

    struct Candidate {
        var result: WebResult
        var score: Double
        var firstSeen: Int
    }

    public func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        guard case .research(let payload) = assignment.job else {
            throw LLMEngineError.generationFailed("expected a research job, got \(assignment.job.kind.rawValue)")
        }
        let clock = Stopwatch()
        let web = WebClient(context: context)
        let fields = payload.fields
        let wanted = max(1, min(payload.maxPages, Self.maxPagesCap))
        var webRequests = 0

        var queries = payload.queries.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if queries.isEmpty { queries = [payload.question] }
        queries = Array(queries.prefix(Self.maxQueries))

        var candidates: [String: Candidate] = [:]
        let searchOutcome = await search(queries, web: web, context: context)
        webRequests += searchOutcome.requests
        merge(searchOutcome.results, into: &candidates, question: payload.question, fields: fields)
        try Task.checkCancellation()

        if candidates.count < wanted + 1 {
            let extra = ownQuery(question: payload.question, fields: fields, used: queries)
            let more = await search([extra], web: web, context: context)
            webRequests += more.requests
            merge(more.results, into: &candidates, question: payload.question, fields: fields)
            try Task.checkCancellation()
        }

        let picked = pick(Array(candidates.values), count: wanted)
        guard !picked.isEmpty else {
            if let error = searchOutcome.firstError { throw error }
            let result = try FindingBuilder.finding(fields: fields, claims: [:], evidence: [], summary: "Search returned no pages to read.")
            return JobOutput(result: result, metrics: JobMetrics(ms: clock.milliseconds, tokensIn: 0, tokensOut: 0, webRequests: webRequests))
        }

        let fetches: [Task<WebPage, Error>] = picked.map { candidate in
            Task {
                try await web.fetch(candidate.result.url, maxChars: Self.fetchChars)
            }
        }
        defer { for task in fetches { task.cancel() } }
        webRequests += fetches.count

        var lastReadError: Error?
        var readings: [PageReading] = []
        var tokensIn = 0
        var tokensOut = 0
        var announced = Set<String>()
        let reader = PageReader(engine: engine)
        let deadline = assignment.deadlineMs > 1e12 ? assignment.deadlineMs : nil
        for (rank, candidate) in picked.enumerated() {
            try Task.checkCancellation()
            if rank > 0, clock.seconds > Self.readingBudgetSeconds { break }
            if rank > 0, let deadline, deadline - Date().timeIntervalSince1970 * 1000 < 20000 { break }
            let url = candidate.result.url
            context.progress("reading \(URLText.short(url))")
            var page: WebPage
            do {
                page = try await fetches[rank].value
            } catch {
                try Task.checkCancellation()
                let snippet = candidate.result.snippet
                guard snippet.count >= 40 else {
                    context.progress("could not read \(URLText.host(url))")
                    continue
                }
                guard let snippetPage = Self.webPage(url: url, title: candidate.result.title, text: snippet) else { continue }
                page = snippetPage
            }
            if page.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let reading: PageReading
            do {
                reading = try await reader.read(page: page, requestedURL: url, question: payload.question, fields: fields, rank: rank)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                try Task.checkCancellation()
                lastReadError = error
                context.progress("could not read \(URLText.host(url))")
                continue
            }
            tokensIn += reading.tokensIn
            tokensOut += reading.tokensOut
            for name in fields where reading.claims[name] != nil && !announced.contains(name) {
                announced.insert(name)
                context.progress("found \(name)")
            }
            readings.append(reading)
            if !fields.isEmpty, fields.allSatisfy({ announced.contains($0) }), readings.count >= 2 || clock.seconds > 9 { break }
        }

        if readings.isEmpty, let lastReadError { throw lastReadError }
        var best: [String: FieldClaim] = [:]
        var all: [FieldClaim] = []
        for reading in readings {
            for name in fields {
                guard let claim = reading.claims[name] else { continue }
                all.append(claim)
                if let current = best[name] {
                    if claim.strength > current.strength + 0.05 || (abs(claim.strength - current.strength) <= 0.05 && claim.rank < current.rank) {
                        best[name] = claim
                    }
                } else {
                    best[name] = claim
                }
            }
        }
        let chosen = fields.compactMap { best[$0] }
        let evidence = FindingBuilder.evidence(for: chosen + all)

        var summary = readings.first { !$0.summary.isEmpty }?.summary ?? ""
        if readings.count > 1 {
            try Task.checkCancellation()
            context.progress("writing summary")
            if let written = try? await writeSummary(question: payload.question, fields: fields, best: best, readings: readings) {
                tokensIn += written.tokensIn
                tokensOut += written.tokensOut
                let clipped = SummaryText.clip(written.text)
                if !clipped.isEmpty { summary = clipped }
            }
        }
        try Task.checkCancellation()
        let result = try FindingBuilder.finding(fields: fields, claims: best, evidence: evidence, summary: summary)
        return JobOutput(
            result: result,
            metrics: JobMetrics(ms: clock.milliseconds, tokensIn: tokensIn, tokensOut: tokensOut, webRequests: webRequests)
        )
    }

    func search(_ queries: [String], web: WebClient, context: JobContext) async -> (results: [(Int, Int, WebResult)], requests: Int, firstError: Error?) {
        for query in queries { context.progress("searching: \(query)") }
        return await withTaskGroup(of: (Int, Result<[WebResult], Error>).self) { group in
            for (index, query) in queries.enumerated() {
                group.addTask {
                    do { return (index, .success(try await web.search(query, limit: 6))) } catch { return (index, .failure(error)) }
                }
            }
            var collected: [(Int, Int, WebResult)] = []
            var firstError: Error?
            for await (index, outcome) in group {
                switch outcome {
                case .success(let results):
                    for (rank, result) in results.enumerated() { collected.append((index, rank, result)) }
                case .failure(let error):
                    if firstError == nil { firstError = error }
                }
            }
            return (collected, queries.count, firstError)
        }
    }

    func merge(_ results: [(Int, Int, WebResult)], into candidates: inout [String: Candidate], question: String, fields: [String]) {
        let terms = Lexicon.queryTerms(question: question, fields: fields).terms
        for (queryIndex, rank, result) in results {
            guard result.url.lowercased().hasPrefix("http") else { continue }
            let key = URLText.key(result.url)
            let words = Set(Lexicon.words(result.title + " " + result.snippet).map(Lexicon.stem))
            let overlap = terms.isEmpty ? 0 : terms.filter { words.contains($0.key) }.map(\.value).reduce(0, +) / Double(terms.count)
            let order = queryIndex * 10 + rank
            let gain = 1 / Double(rank + 1)
            if var existing = candidates[key] {
                existing.score += gain
                existing.firstSeen = min(existing.firstSeen, order)
                candidates[key] = existing
            } else {
                var penalty = 0.0
                let lowered = result.url.lowercased()
                if lowered.hasSuffix(".pdf") { penalty += 0.4 }
                if ["youtube.com", "reddit.com", "x.com", "twitter.com", "facebook.com", "linkedin.com", "instagram.com"].contains(URLText.host(result.url)) {
                    penalty += 0.6
                }
                candidates[key] = Candidate(result: result, score: gain + overlap * 1.5 - penalty, firstSeen: order)
            }
        }
    }

    func pick(_ candidates: [Candidate], count: Int) -> [Candidate] {
        let sorted = candidates.sorted { $0.score == $1.score ? $0.firstSeen < $1.firstSeen : $0.score > $1.score }
        var picked: [Candidate] = []
        var hosts = Set<String>()
        for candidate in sorted where picked.count < count {
            let host = URLText.host(candidate.result.url)
            if hosts.contains(host) { continue }
            hosts.insert(host)
            picked.append(candidate)
        }
        for candidate in sorted where picked.count < count {
            if !picked.contains(where: { URLText.key($0.result.url) == URLText.key(candidate.result.url) }) {
                picked.append(candidate)
            }
        }
        return picked
    }

    static func webPage(url: String, title: String, text: String) -> WebPage? {
        guard let data = try? JSONEncoder().encode(["url": url, "title": title, "text": text]) else { return nil }
        return try? JSONDecoder().decode(WebPage.self, from: data)
    }

    func ownQuery(question: String, fields: [String], used: [String]) -> String {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        if !used.contains(where: { $0.caseInsensitiveCompare(trimmed) == .orderedSame }) { return trimmed }
        return (Lexicon.words(trimmed) + fields.flatMap(Lexicon.fieldWords)).filter { !Lexicon.stopwords.contains($0) }.joined(separator: " ")
    }

    func writeSummary(question: String, fields: [String], best: [String: FieldClaim], readings: [PageReading]) async throws -> LLMReply {
        let facts = fields.map { name in
            if let claim = best[name] { return "\(name): \(claim.value) (from \(URLText.host(claim.url)))" }
            return "\(name): not found"
        }.joined(separator: "\n")
        let notes = readings.filter { !$0.summary.isEmpty }.map { "- \(URLText.host($0.url)): \($0.summary)" }.joined(separator: "\n")
        let prompt = """
        Question: \(question)
        Verified facts:
        \(facts)
        Page notes:
        \(notes)
        Answer the question in one to three plain sentences using only the facts and notes above.
        """
        let request = LLMRequest(
            system: "You write short, exact answers from verified research notes. No preamble.",
            prompt: prompt,
            maxOutputTokens: 110
        )
        return try await engine.generate(request, onPartial: nil)
    }
}
