import Foundation
import NightshiftCore

struct FieldClaim: Sendable {
    var value: String
    var quote: String
    var url: String
    var strength: Double
    var rank: Int
}

struct PageReading: Sendable {
    var url: String
    var claims: [String: FieldClaim]
    var summary: String
    var tokensIn: Int
    var tokensOut: Int
    var dropped: [String]
}

struct DraftField {
    var value: String?
    var quote: String?
}

enum ExtractionPrompt {
    static let system = """
    You extract facts from one web page. Use only the page text. A quote must be copied exactly, character for character, \
    from the page text. If the page does not state a field, leave its value and quote empty. Reply with compact JSON on \
    one line, no indentation.
    """

    static func user(question: String, fields: [String], title: String, url: String, passages: String) -> String {
        let fieldLines = fields.map { "- \($0)" }.joined(separator: "\n")
        return """
        Question: \(question)
        Fields:
        \(fieldLines)
        Page title: \(title)
        Page URL: \(url)
        Page text:
        \"\"\"
        \(passages)
        \"\"\"
        For every field give "value" (short, as stated on the page) and "quote" (one sentence copied exactly from the page text that contains the value, under 30 words). Then "summary": one or two sentences answering the question from this page.
        """
    }

    static func maxOutputTokens(fieldCount: Int) -> Int {
        min(520, 90 + 80 * max(1, fieldCount))
    }

    static func parse(_ text: String, fields: [String]) -> (fields: [String: DraftField], summary: String) {
        guard let object = jsonObject(text) else { return ([:], "") }
        let summary = (object["summary"] as? String) ?? ""
        let container = (object["fields"] as? [String: Any]) ?? object
        var out: [String: DraftField] = [:]
        for name in fields {
            guard let raw = container[name] ?? container[name.lowercased()] else { continue }
            if let entry = raw as? [String: Any] {
                out[name] = DraftField(value: stringValue(entry["value"]), quote: stringValue(entry["quote"]))
            } else {
                out[name] = DraftField(value: stringValue(raw), quote: nil)
            }
        }
        return (out, summary)
    }

    static func stringValue(_ raw: Any?) -> String? {
        switch raw {
        case let text as String:
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let lowered = trimmed.lowercased()
            if trimmed.isEmpty || ["null", "none", "n/a", "unknown", "not stated", "not found", "not mentioned"].contains(lowered) { return nil }
            return trimmed
        case let number as NSNumber:
            return number.stringValue
        default:
            return nil
        }
    }

    static func jsonObject(_ text: String) -> [String: Any]? {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end else { return nil }
        let slice = String(text[start...end])
        guard let data = slice.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}

struct PageReader: Sendable {
    let engine: any LLMEngine

    func read(page: WebPage, requestedURL: String, question: String, fields: [String], rank: Int = 0) async throws -> PageReading {
        let evidence = PageEvidence(url: requestedURL, text: page.text)
        let readable = MarkupStripper.text(page.text)
        var budget = engine.passageTokenBudget
        var attempt = 0
        while true {
            try Task.checkCancellation()
            let passages = PassageSelector.select(
                text: readable,
                question: question,
                fields: fields,
                budgetChars: TokenEstimate.chars(forTokens: budget)
            )
            let request = LLMRequest(
                system: ExtractionPrompt.system,
                prompt: ExtractionPrompt.user(question: question, fields: fields, title: page.title, url: requestedURL, passages: passages),
                maxOutputTokens: ExtractionPrompt.maxOutputTokens(fieldCount: fields.count),
                extractionFields: fields
            )
            do {
                let reply = try await engine.generate(request, onPartial: nil)
                return finish(reply: reply, evidence: evidence, question: question, fields: fields, rank: rank)
            } catch LLMEngineError.contextTooLarge(let detail) {
                attempt += 1
                if attempt > 2 { throw LLMEngineError.contextTooLarge(detail) }
                budget = budget / 2
            }
        }
    }

    func finish(reply: LLMReply, evidence: PageEvidence, question: String, fields: [String], rank: Int) -> PageReading {
        let draft = ExtractionPrompt.parse(reply.text, fields: fields)
        let focus = Set(Lexicon.queryTerms(question: question, fields: fields).terms.filter { $0.value >= 1 }.keys)
        var claims: [String: FieldClaim] = [:]
        var dropped: [String] = []
        for name in fields {
            guard let field = draft.fields[name], let value = field.value else { continue }
            guard FieldSanity.accepts(field: name, value: value) else {
                dropped.append(name)
                continue
            }
            if let supported = evidence.repair(quote: field.quote, value: value, focus: focus) {
                let strength = supported.strength + 0.5 * FieldSanity.relevance(field: name, quote: supported.quote)
                claims[name] = FieldClaim(value: value, quote: supported.quote, url: evidence.url, strength: strength, rank: rank)
            } else {
                dropped.append(name)
            }
        }
        return PageReading(
            url: evidence.url,
            claims: claims,
            summary: SummaryText.clip(draft.summary),
            tokensIn: reply.tokensIn,
            tokensOut: reply.tokensOut,
            dropped: dropped
        )
    }
}

enum FieldSanity {
    static let numericWords: Set<String> = [
        "usd", "eur", "gbp", "price", "pricing", "cost", "revenue", "amount", "count", "number", "employees", "valuation",
        "rate", "percent", "percentage", "size", "total", "raised", "funding", "speed", "hourly", "fee", "salary", "budget",
    ]

    static func accepts(field: String, value: String) -> Bool {
        let words = Lexicon.fieldWords(field)
        if words.last == "year" || words.contains("founded") {
            return value.range(of: "(^|[^0-9])(1[5-9][0-9][0-9]|20[0-9][0-9])([^0-9]|$)", options: .regularExpression) != nil
        }
        if !Set(words).isDisjoint(with: numericWords) {
            return value.rangeOfCharacter(from: .decimalDigits) != nil
        }
        return true
    }

    static func relevance(field: String, quote: String) -> Double {
        let primary = Lexicon.fieldWords(field).filter {
            !Lexicon.stopwords.contains($0) && !ValueSignature.unitWords.contains($0) && $0.count > 1
        }
        guard !primary.isEmpty else { return 0 }
        let quoteWords = Set(Lexicon.words(MarkupStripper.text(quote)).map(Lexicon.stem))
        let hits = primary.filter { word in
            ([word] + (Lexicon.synonyms[word] ?? [])).contains { quoteWords.contains(Lexicon.stem($0)) }
        }
        return Double(hits.count) / Double(primary.count)
    }
}

enum SummaryText {
    static func clip(_ text: String, sentences limit: Int = 3, characters: Int = 480) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let ranges = Sentences.split(trimmed)
        var out = ranges.prefix(limit).map { String(trimmed[$0]) }.joined(separator: " ")
        if out.count > characters {
            out = String(out.prefix(characters)).trimmingCharacters(in: .whitespaces)
        }
        return out
    }
}

enum FindingBuilder {
    static func finding(fields: [String], claims: [String: FieldClaim], evidence: [Evidence], summary: String) throws -> JSONValue {
        var values: [String: JSONValue] = [:]
        for name in fields {
            if let claim = claims[name] { values[name] = .string(claim.value) } else { values[name] = .null }
        }
        let evidenceValues = evidence.map { JSONValue.object(["url": .string($0.url), "quote": .string($0.quote)]) }
        return .object([
            "fields": .object(values),
            "summary": .string(summary),
            "evidence": .array(evidenceValues),
        ])
    }

    static func evidence(for claims: [FieldClaim]) -> [Evidence] {
        var seen = Set<String>()
        var out: [Evidence] = []
        for claim in claims {
            let key = claim.url + "\u{1}" + normalizeForQuote(claim.quote)
            if seen.insert(key).inserted {
                out.append(Evidence(url: claim.url, quote: claim.quote))
            }
        }
        return out
    }
}

enum URLText {
    static func short(_ raw: String) -> String {
        guard let url = URL(string: raw), let host = url.host else { return raw }
        var label = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        let path = url.path
        if path.count > 1 {
            label += path.count > 32 ? String(path.prefix(31)) + "…" : path
        }
        return label
    }

    static func host(_ raw: String) -> String {
        guard let host = URL(string: raw)?.host?.lowercased() else { return raw.lowercased() }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }

    static func key(_ raw: String) -> String {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespaces)) else { return raw.lowercased() }
        var path = url.path
        if path.count > 1, path.hasSuffix("/") { path.removeLast() }
        let query = url.query.map { "?" + $0 } ?? ""
        return host(raw) + path + query
    }
}
