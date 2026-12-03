import Foundation

enum Lexicon {
    static let stopwords: Set<String> = [
        "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "by", "with", "at", "from", "as", "is", "are",
        "was", "were", "be", "been", "it", "its", "this", "that", "these", "those", "what", "which", "who", "whom",
        "how", "does", "do", "did", "much", "many", "per", "about", "into", "than", "their", "there", "they", "we",
        "you", "your", "our", "us", "i", "me", "my", "has", "have", "had", "will", "would", "can", "could", "should",
        "not", "no", "yes", "if", "then", "so", "such", "any", "all", "each", "also", "more", "most", "other", "some",
    ]

    static let synonyms: [String: [String]] = [
        "lead": ["led", "leading"],
        "investor": ["investors", "investment", "backed", "capital", "ventures", "partners"],
        "raised": ["raise", "raises", "funding", "round", "financing"],
        "raise": ["raised", "raises", "funding", "round", "financing"],
        "funding": ["raised", "raises", "round", "financing", "investment"],
        "price": ["pricing", "cost", "costs", "rate", "hr", "hour", "hourly"],
        "pricing": ["price", "cost", "rate", "hr", "hour"],
        "cost": ["price", "pricing", "costs", "rate"],
        "charge": ["price", "pricing", "cost", "rate"],
        "hour": ["hr", "hourly", "h"],
        "hourly": ["hr", "hour"],
        "revenue": ["arr", "sales", "run", "rate"],
        "founded": ["founded", "established", "since"],
        "employees": ["employees", "staff", "headcount", "team", "people"],
        "headquarters": ["headquartered", "based", "hq"],
        "ceo": ["chief", "executive", "founder"],
        "valuation": ["valued", "unicorn"],
        "date": ["announced", "today", "on"],
        "usd": ["$", "dollars", "million", "billion"],
        "eur": ["€", "euros", "million", "billion"],
    ]

    static let numericHints: Set<String> = [
        "usd", "eur", "price", "pricing", "cost", "revenue", "raised", "raise", "funding", "amount", "number", "count",
        "year", "date", "valuation", "employees", "size", "total", "rate", "hour", "hourly", "percent", "share", "gb",
        "tokens", "speed", "capacity", "parameters", "per",
    ]

    static func words(_ text: String) -> [String] {
        var out: [String] = []
        var current = ""
        for scalar in text.lowercased().unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) {
                current.unicodeScalars.append(scalar)
            } else if !current.isEmpty {
                out.append(current)
                current = ""
            }
        }
        if !current.isEmpty { out.append(current) }
        return out
    }

    static func stem(_ word: String) -> String {
        if word.count > 4, word.hasSuffix("ies") { return String(word.dropLast(3)) + "y" }
        if word.count > 3, word.hasSuffix("s"), !word.hasSuffix("ss") { return String(word.dropLast()) }
        return word
    }

    static func fieldWords(_ field: String) -> [String] {
        var spaced = ""
        var previousLower = false
        for character in field {
            if character.isUppercase && previousLower { spaced.append(" ") }
            previousLower = character.isLowercase
            spaced.append(character == "_" || character == "-" ? " " : character)
        }
        return words(spaced)
    }

    static func queryTerms(question: String, fields: [String]) -> (terms: [String: Double], wantsNumbers: Bool) {
        var terms: [String: Double] = [:]
        var wantsNumbers = false
        let questionWords = words(question)
        let fieldWordList = fields.flatMap(fieldWords)
        for word in questionWords + fieldWordList {
            if numericHints.contains(word) { wantsNumbers = true }
            guard !stopwords.contains(word), word.count > 1 || word == "$" else { continue }
            terms[stem(word), default: 0] = max(terms[stem(word)] ?? 0, 1)
            for synonym in synonyms[word] ?? [] {
                let key = stem(synonym)
                if terms[key] == nil { terms[key] = 0.5 }
            }
        }
        if question.contains("$") || question.lowercased().contains("price") { wantsNumbers = true }
        return (terms, wantsNumbers)
    }
}

struct PageChunk {
    let order: Int
    let text: String
    var score: Double = 0
}

enum PassageSelector {
    static let targetChunkChars = 700
    static let maxChunkChars = 1100

    static func chunks(_ text: String) -> [String] {
        let lines = text.components(separatedBy: .newlines)
        var blocks: [String] = []
        var current = ""
        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                if !current.isEmpty, current.count >= targetChunkChars / 3 {
                    blocks.append(current)
                    current = ""
                }
                continue
            }
            if current.isEmpty {
                current = trimmed
            } else if current.count + trimmed.count + 1 <= targetChunkChars {
                current += "\n" + trimmed
            } else {
                blocks.append(current)
                current = trimmed
            }
        }
        if !current.isEmpty { blocks.append(current) }
        return blocks.flatMap(splitLong)
    }

    static func splitLong(_ block: String) -> [String] {
        guard block.count > maxChunkChars else { return [block] }
        var pieces: [String] = []
        var current = ""
        for sentence in Sentences.split(block) {
            let piece = String(block[sentence])
            if current.count + piece.count > targetChunkChars, !current.isEmpty {
                pieces.append(current)
                current = ""
            }
            current += current.isEmpty ? piece : " " + piece
            while current.count > maxChunkChars {
                let cut = current.index(current.startIndex, offsetBy: targetChunkChars)
                pieces.append(String(current[..<cut]))
                current = String(current[cut...])
            }
        }
        if !current.isEmpty { pieces.append(current) }
        return pieces
    }

    static func select(text: String, question: String, fields: [String], budgetChars: Int) -> String {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.count <= budgetChars { return cleaned }
        var pieces = chunks(cleaned).enumerated().map { PageChunk(order: $0.offset, text: $0.element) }
        guard !pieces.isEmpty else { return String(cleaned.prefix(budgetChars)) }
        let query = Lexicon.queryTerms(question: question, fields: fields)
        let chunkWords = pieces.map { Set(Lexicon.words($0.text).map(Lexicon.stem)) }
        var documentFrequency: [String: Int] = [:]
        for words in chunkWords {
            for term in query.terms.keys where words.contains(term) {
                documentFrequency[term, default: 0] += 1
            }
        }
        let total = Double(pieces.count)
        for index in pieces.indices {
            let words = Lexicon.words(pieces[index].text).map(Lexicon.stem)
            var frequency: [String: Int] = [:]
            for word in words where query.terms[word] != nil { frequency[word, default: 0] += 1 }
            var score = 0.0
            for (term, count) in frequency {
                let idf = log(1 + total / Double(documentFrequency[term] ?? 1))
                score += (query.terms[term] ?? 0) * idf * (1 + log(Double(count)))
            }
            let raw = pieces[index].text
            if query.wantsNumbers, raw.rangeOfCharacter(from: .decimalDigits) != nil {
                score += raw.contains("$") || raw.contains("€") || raw.contains("%") ? 1.0 : 0.5
            }
            if index == 0 { score += 0.4 }
            let length = Double(max(raw.count, 80))
            pieces[index].score = score / pow(length / 400, 0.3)
        }
        var chosen: [PageChunk] = []
        var used = 0
        for piece in pieces.sorted(by: { $0.score > $1.score }) {
            let cost = piece.text.count + 2
            if used + cost > budgetChars {
                if chosen.isEmpty {
                    chosen.append(PageChunk(order: piece.order, text: String(piece.text.prefix(budgetChars))))
                    used = budgetChars
                }
                continue
            }
            chosen.append(piece)
            used += cost
        }
        return chosen.sorted { $0.order < $1.order }.map(\.text).joined(separator: "\n\n")
    }
}

enum Sentences {
    static func split(_ text: String) -> [Range<String.Index>] {
        var ranges: [Range<String.Index>] = []
        var start = text.startIndex
        var index = text.startIndex
        while index < text.endIndex {
            let character = text[index]
            let next = text.index(after: index)
            var boundary: String.Index?
            if character.isNewline {
                boundary = next
            } else if character == "." || character == "!" || character == "?" || character == "|" {
                if next == text.endIndex || text[next].isWhitespace {
                    boundary = next
                }
            }
            if let boundary {
                appendTrimmed(text, start..<boundary, into: &ranges)
                start = boundary
            }
            index = next
        }
        appendTrimmed(text, start..<text.endIndex, into: &ranges)
        return ranges
    }

    static func appendTrimmed(_ text: String, _ range: Range<String.Index>, into ranges: inout [Range<String.Index>]) {
        var lower = range.lowerBound
        var upper = range.upperBound
        while lower < upper, text[lower].isWhitespace { lower = text.index(after: lower) }
        while upper > lower, text[text.index(before: upper)].isWhitespace { upper = text.index(before: upper) }
        if lower < upper { ranges.append(lower..<upper) }
    }
}
