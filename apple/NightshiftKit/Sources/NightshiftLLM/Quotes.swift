import Foundation
import NightshiftCore

struct SupportedQuote: Sendable {
    var quote: String
    var strength: Double
}

struct ValueSignature {
    let numbers: [String]
    let words: [String]

    static let unitWords: Set<String> = [
        "million", "billion", "thousand", "trillion", "usd", "eur", "gbp", "dollar", "dollars", "euro", "euros", "m", "b",
        "k", "bn", "mn", "per", "hour", "hr", "h", "month", "year", "approximately", "about", "around", "over", "roughly",
        "us", "the", "a", "an", "and", "of", "in", "for", "on", "at", "to", "by", "with",
    ]

    init(_ value: String) {
        numbers = ValueSignature.numberKeys(value)
        words = Lexicon.words(value)
            .filter { $0.rangeOfCharacter(from: .decimalDigits) == nil }
            .filter { !ValueSignature.unitWords.contains($0) && $0.count > 1 }
            .map(Lexicon.stem)
    }

    var isEmpty: Bool { numbers.isEmpty && words.isEmpty }

    static func numberKeys(_ text: String) -> [String] {
        var keys: [String] = []
        var current = ""
        var characters = Array(text)
        characters.append(" ")
        for (offset, character) in characters.enumerated() {
            if character.isASCII && character.isNumber {
                current.append(character)
            } else if (character == "," || character == ".") && !current.isEmpty, offset + 1 < characters.count, characters[offset + 1].isASCII && characters[offset + 1].isNumber {
                continue
            } else if !current.isEmpty {
                var key = current
                while key.count > 1, key.hasSuffix("0") { key.removeLast() }
                while key.count > 1, key.hasPrefix("0") { key.removeFirst() }
                keys.append(key)
                current = ""
            }
        }
        return keys
    }

    func support(in span: String) -> Double {
        if isEmpty { return 0 }
        let spanNumbers = Set(ValueSignature.numberKeys(span))
        let spanWords = Set(Lexicon.words(span).map(Lexicon.stem))
        let numberHits = numbers.filter { spanNumbers.contains($0) }.count
        let wordHits = words.filter { spanWords.contains($0) }.count
        let wordCoverage = words.isEmpty ? 0 : Double(wordHits) / Double(words.count)
        if numbers.isEmpty { return wordCoverage }
        if numberHits == 0 { return 0 }
        let numberCoverage = Double(numberHits) / Double(numbers.count)
        return words.isEmpty ? numberCoverage : 0.75 * numberCoverage + 0.25 * wordCoverage
    }
}

final class PageEvidence: @unchecked Sendable {
    static let minimumQuoteChars = 20
    static let maximumQuoteChars = 320

    let url: String
    let text: String
    let normalized: String
    private lazy var sentenceRanges: [Range<String.Index>] = Sentences.split(text)
    private lazy var looseIndex: (characters: [Character], origins: [String.Index]) = PageEvidence.looseMap(text)

    init(url: String, text: String) {
        self.url = url
        self.text = text
        self.normalized = normalizeForQuote(text)
    }

    func contains(_ quote: String) -> Bool {
        let needle = normalizeForQuote(quote)
        guard needle.count >= PageEvidence.minimumQuoteChars, PageEvidence.isPortable(quote) else { return false }
        return normalized.range(of: needle, options: .literal) != nil
    }

    static func isPortable(_ quote: String) -> Bool {
        !quote.unicodeScalars.contains { $0 == "\u{FEFF}" || $0 == "\u{0085}" || $0 == "\u{180E}" || $0 == "\u{03A3}" }
    }

    func repair(quote: String?, value: String, focus: Set<String> = []) -> SupportedQuote? {
        let signature = ValueSignature(value)
        var unsupported: SupportedQuote?
        if let quote, !quote.isEmpty {
            for candidate in quoteCandidates(quote) {
                var found: String?
                if contains(candidate) {
                    found = candidate
                } else if let located = locateLoosely(candidate), contains(located) {
                    found = located
                }
                guard let found else { continue }
                let support = signature.support(in: found)
                if support > 0 || signature.isEmpty {
                    return SupportedQuote(quote: found, strength: 1 + support)
                }
                if unsupported == nil { unsupported = SupportedQuote(quote: found, strength: 0.25) }
            }
        }
        return snap(signature: signature, hint: quote, focus: focus) ?? unsupported
    }

    func quoteCandidates(_ quote: String) -> [String] {
        var trimmed = quote.trimmingCharacters(in: .whitespacesAndNewlines)
        for wrapper in ["\"", "“", "”", "'"] {
            if trimmed.hasPrefix(wrapper) { trimmed.removeFirst() }
            if trimmed.hasSuffix(wrapper) { trimmed.removeLast() }
        }
        var candidates = [trimmed]
        let pieces = trimmed.components(separatedBy: "...").flatMap { $0.components(separatedBy: "…") }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count >= PageEvidence.minimumQuoteChars }
            .sorted { $0.count > $1.count }
        if pieces.count > 1 || (pieces.first.map { $0 != trimmed } ?? false) {
            candidates.append(contentsOf: pieces)
        }
        if trimmed.hasSuffix(".") {
            candidates.append(String(trimmed.dropLast()))
        }
        return candidates
    }

    func locateLoosely(_ quote: String) -> String? {
        let needle = PageEvidence.looseMap(quote).characters
        let haystack = looseIndex.characters
        guard needle.count >= 12, needle.count <= haystack.count, let first = needle.first else { return nil }
        let limit = haystack.count - needle.count
        var start = 0
        while start <= limit {
            if haystack[start] == first {
                var matched = true
                var offset = 1
                while offset < needle.count {
                    if haystack[start + offset] != needle[offset] { matched = false; break }
                    offset += 1
                }
                if matched {
                    let lower = looseIndex.origins[start]
                    let upper = text.index(after: looseIndex.origins[start + needle.count - 1])
                    let span = String(text[lower..<upper]).trimmingCharacters(in: .whitespacesAndNewlines)
                    return span
                }
            }
            start += 1
        }
        return nil
    }

    static func looseMap(_ source: String) -> (characters: [Character], origins: [String.Index]) {
        var characters: [Character] = []
        var origins: [String.Index] = []
        characters.reserveCapacity(source.count)
        origins.reserveCapacity(source.count)
        let stripped = MarkupStripper.strip(source)
        for (character, index) in zip(stripped.characters, stripped.origins) {
            if character.isWhitespace {
                if let last = characters.last, last != " " {
                    characters.append(" ")
                    origins.append(index)
                }
            } else if "*_`#>|\\".contains(character) {
            } else {
                let mapped: String
                switch character {
                case "‘", "’", "‚", "‛": mapped = "'"
                case "“", "”", "„", "‟": mapped = "\""
                case "–", "—", "−": mapped = "-"
                default: mapped = String(character).lowercased()
                }
                for piece in mapped {
                    characters.append(piece)
                    origins.append(index)
                }
            }
        }
        while characters.last == " " {
            characters.removeLast()
            origins.removeLast()
        }
        return (characters, origins)
    }

    func snap(signature: ValueSignature, hint: String?, focus: Set<String>) -> SupportedQuote? {
        guard !signature.isEmpty else { return nil }
        let hintWords = Set(Lexicon.words(hint ?? "").map(Lexicon.stem))
        var best: (quote: String, support: Double, score: Double)?
        let ranges = sentenceRanges
        let distinctive = distinctiveTerms(focus, ranges: ranges)
        for (offset, range) in ranges.enumerated() {
            let single = String(text[range])
            var spans: [(String, Int)] = []
            if single.count > PageEvidence.maximumQuoteChars {
                if let window = window(in: single, signature: signature) { spans.append((window, 0)) }
            } else {
                spans.append((single, 0))
                var last = offset
                while last + 1 < ranges.count, last - offset < 4 {
                    last += 1
                    let extended = String(text[range.lowerBound..<ranges[last].upperBound])
                    if extended.count > 260 { break }
                    spans.append((extended, last - offset))
                }
            }
            for (span, extra) in spans {
                guard normalizeForQuote(span).count >= PageEvidence.minimumQuoteChars else { continue }
                let support = signature.support(in: span)
                guard support >= 0.5, contains(span) else { continue }
                let spanWords = Set(Lexicon.words(MarkupStripper.text(span)).map(Lexicon.stem))
                let overlap = hintWords.isEmpty ? 0 : Double(hintWords.intersection(spanWords).count) / Double(hintWords.count)
                let focusHits = distinctive.isEmpty ? 0 : Double(distinctive.intersection(spanWords).count) / Double(distinctive.count)
                let brevity = 1 / (1 + Double(span.count) / 300)
                let score = support * 2 + overlap + focusHits * 1.2 + brevity * 0.3 - Double(extra) * 0.15
                if best == nil || score > best!.score {
                    best = (span, support, score)
                }
            }
        }
        guard let best else { return nil }
        return SupportedQuote(quote: best.quote, strength: best.support)
    }

    func distinctiveTerms(_ focus: Set<String>, ranges: [Range<String.Index>]) -> Set<String> {
        guard !focus.isEmpty, !ranges.isEmpty else { return [] }
        var frequency: [String: Int] = [:]
        for range in ranges {
            let words = Set(Lexicon.words(String(text[range])).map(Lexicon.stem))
            for term in focus where words.contains(term) { frequency[term, default: 0] += 1 }
        }
        let limit = max(2, Int(Double(ranges.count) * 0.2))
        return Set(focus.filter { (frequency[$0] ?? 0) > 0 && (frequency[$0] ?? 0) <= limit })
    }

    func window(in span: String, signature: ValueSignature) -> String? {
        let lowered = span.lowercased()
        var anchor: String.Index?
        for key in signature.numbers + signature.words {
            if let found = lowered.range(of: key) {
                anchor = found.lowerBound
                break
            }
        }
        guard let anchor else { return nil }
        let characters = Array(span)
        let lowerOffsetsFromStart = lowered.distance(from: lowered.startIndex, to: anchor)
        guard lowerOffsetsFromStart <= characters.count else { return nil }
        var lower = max(0, lowerOffsetsFromStart - 140)
        var upper = min(characters.count, lowerOffsetsFromStart + 160)
        while lower > 0, !characters[lower - 1].isWhitespace { lower -= 1 }
        while upper < characters.count, !characters[upper].isWhitespace { upper += 1 }
        let piece = String(characters[lower..<upper]).trimmingCharacters(in: .whitespacesAndNewlines)
        return piece.count >= PageEvidence.minimumQuoteChars ? piece : nil
    }
}

enum MarkupStripper {
    static func strip(_ source: String) -> (characters: [Character], origins: [String.Index]) {
        let characters = Array(source)
        let indices = Array(source.indices)
        var keep = [Bool](repeating: true, count: characters.count)
        let count = characters.count
        var position = 0
        while position < count {
            let character = characters[position]
            let isImage = character == "!" && position + 1 < count && characters[position + 1] == "["
            if character == "[" || isImage {
                let open = isImage ? position + 1 : position
                if let close = find("]", in: characters, from: open + 1, limit: 300, stopAtNewline: true),
                   close + 1 < count, characters[close + 1] == "(",
                   let paren = find(")", in: characters, from: close + 2, limit: 600, stopAtNewline: true) {
                    if isImage {
                        for offset in position...paren { keep[offset] = false }
                    } else {
                        keep[open] = false
                        for offset in close...paren { keep[offset] = false }
                    }
                    position = paren + 1
                    continue
                }
            }
            if character == "h", startsURL(characters, at: position) {
                var end = position
                while end < count, !characters[end].isWhitespace, characters[end] != ")" {
                    keep[end] = false
                    end += 1
                }
                position = end
                continue
            }
            position += 1
        }
        var outCharacters: [Character] = []
        var outOrigins: [String.Index] = []
        outCharacters.reserveCapacity(count)
        outOrigins.reserveCapacity(count)
        for offset in 0..<count where keep[offset] {
            outCharacters.append(characters[offset])
            outOrigins.append(indices[offset])
        }
        return (outCharacters, outOrigins)
    }

    static func text(_ source: String) -> String {
        var out = String(strip(source).characters)
        while out.contains("  ") { out = out.replacingOccurrences(of: "  ", with: " ") }
        while out.contains("\n\n\n") { out = out.replacingOccurrences(of: "\n\n\n", with: "\n\n") }
        return out
    }

    static func find(_ target: Character, in characters: [Character], from start: Int, limit: Int, stopAtNewline: Bool) -> Int? {
        var offset = start
        let end = min(characters.count, start + limit)
        while offset < end {
            let character = characters[offset]
            if character == target { return offset }
            if stopAtNewline && character.isNewline { return nil }
            offset += 1
        }
        return nil
    }

    static func startsURL(_ characters: [Character], at position: Int) -> Bool {
        for prefix in ["https://", "http://"] {
            let pattern = Array(prefix)
            if position + pattern.count <= characters.count, Array(characters[position..<(position + pattern.count)]) == pattern {
                return true
            }
        }
        return false
    }
}
