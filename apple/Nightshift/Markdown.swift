import SwiftUI

enum MarkdownBlock: Hashable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case bullets([String])
    case numbered([String])
    case table(header: [String], rows: [[String]])
    case code(String)
    case quote(String)
    case rule
}

enum MarkdownParser {
    static func blocks(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var list: [String] = []
        var listOrdered = false
        var table: [String] = []
        var code: [String]?
        var quote: [String] = []

        func flushParagraph() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph.joined(separator: " "))) }
            paragraph = []
        }
        func flushList() {
            if !list.isEmpty { blocks.append(listOrdered ? .numbered(list) : .bullets(list)) }
            list = []
        }
        func flushTable() {
            guard !table.isEmpty else { return }
            let rows = table.map(cells).filter { row in !row.allSatisfy(isSeparatorCell) }
            if let header = rows.first {
                blocks.append(.table(header: header, rows: Array(rows.dropFirst())))
            }
            table = []
        }
        func flushQuote() {
            if !quote.isEmpty { blocks.append(.quote(quote.joined(separator: " "))) }
            quote = []
        }
        func flushAll() {
            flushParagraph()
            flushList()
            flushTable()
            flushQuote()
        }

        for rawLine in source.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if var open = code {
                if line.hasPrefix("```") {
                    blocks.append(.code(open.joined(separator: "\n")))
                    code = nil
                } else {
                    open.append(rawLine)
                    code = open
                }
                continue
            }
            if line.hasPrefix("```") {
                flushAll()
                code = []
                continue
            }
            if line.isEmpty {
                flushAll()
                continue
            }
            if line.hasPrefix("|") {
                flushParagraph()
                flushList()
                flushQuote()
                table.append(line)
                continue
            } else {
                flushTable()
            }
            if let heading = headingLevel(line) {
                flushAll()
                let text = line.drop(while: { $0 == "#" }).trimmingCharacters(in: .whitespaces)
                blocks.append(.heading(level: heading, text: text))
                continue
            }
            if line == "---" || line == "***" || line == "___" {
                flushAll()
                blocks.append(.rule)
                continue
            }
            if line.hasPrefix(">") {
                flushParagraph()
                flushList()
                quote.append(line.dropFirst().trimmingCharacters(in: .whitespaces))
                continue
            }
            if let item = bulletItem(line) {
                flushParagraph()
                flushQuote()
                if !list.isEmpty && listOrdered { flushList() }
                listOrdered = false
                list.append(item)
                continue
            }
            if let item = numberedItem(line) {
                flushParagraph()
                flushQuote()
                if !list.isEmpty && !listOrdered { flushList() }
                listOrdered = true
                list.append(item)
                continue
            }
            if !list.isEmpty && rawLine.hasPrefix("  ") {
                list[list.count - 1] += " " + line
                continue
            }
            flushList()
            flushQuote()
            paragraph.append(line)
        }
        if let open = code { blocks.append(.code(open.joined(separator: "\n"))) }
        flushAll()
        return blocks
    }

    private static func headingLevel(_ line: String) -> Int? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return hashes
    }

    private static func bulletItem(_ line: String) -> String? {
        for marker in ["- ", "* ", "+ ", "• "] where line.hasPrefix(marker) {
            return String(line.dropFirst(marker.count))
        }
        return nil
    }

    private static func numberedItem(_ line: String) -> String? {
        let digits = line.prefix(while: \.isNumber)
        guard !digits.isEmpty, digits.count < 4 else { return nil }
        let rest = line.dropFirst(digits.count)
        guard let first = rest.first, first == "." || first == ")", rest.dropFirst().first == " " else { return nil }
        return String(rest.dropFirst(2))
    }

    private static func cells(_ line: String) -> [String] {
        var body = Substring(line)
        if body.hasPrefix("|") { body = body.dropFirst() }
        if body.hasSuffix("|") { body = body.dropLast() }
        return body.split(separator: "|", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func isSeparatorCell(_ cell: String) -> Bool {
        !cell.isEmpty && cell.allSatisfy { $0 == "-" || $0 == ":" || $0 == " " }
    }

    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var result = (try? AttributedString(markdown: text, options: options)) ?? AttributedString(text)
        for run in result.runs where run.link != nil {
            result[run.range].underlineStyle = Text.LineStyle(pattern: .solid, color: Ink.faint)
        }
        for run in result.runs {
            if let intent = run.inlinePresentationIntent, intent.contains(.code) {
                result[run.range].font = .system(.body, design: .monospaced)
            }
        }
        return result
    }
}

struct MarkdownView: View {
    let source: String
    var bodySize: CGFloat = 17
    @Environment(\.typeScale) private var scale

    var body: some View {
        let blocks = MarkdownParser.blocks(source)
        VStack(alignment: .leading, spacing: scale.pt(bodySize * 0.75)) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                blockView(block, first: index == 0)
            }
        }
        .tint(Ink.primary)
        .textSelection(.enabled)
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, first: Bool) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(MarkdownParser.inline(text))
                .font(scale.sans(level <= 2 ? bodySize * 1.3 : bodySize * 1.02, level <= 2 ? .semibold : .semibold))
                .foregroundStyle(level <= 2 ? Ink.primary : Ink.primary.opacity(0.86))
                .tracking(level <= 2 ? -0.2 : 0)
                .padding(.top, first ? 0 : scale.pt(bodySize * (level <= 2 ? 0.6 : 0.35)))
                .fixedSize(horizontal: false, vertical: true)
        case .paragraph(let text):
            Text(MarkdownParser.inline(text))
                .font(scale.sans(bodySize))
                .foregroundStyle(Ink.primary.opacity(0.86))
                .lineSpacing(scale.pt(bodySize * 0.28))
                .fixedSize(horizontal: false, vertical: true)
        case .bullets(let items):
            listView(items.map { ("–", $0) })
        case .numbered(let items):
            listView(items.enumerated().map { ("\($0.offset + 1).", $0.element) })
        case .table(let header, let rows):
            tableView(header: header, rows: rows)
        case .code(let text):
            Text(text)
                .font(scale.mono(bodySize * 0.82))
                .foregroundStyle(Ink.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, scale.pt(14))
                .overlay(alignment: .leading) { Rectangle().fill(Ink.hairline).frame(width: 1) }
        case .quote(let text):
            Text(MarkdownParser.inline(text))
                .font(scale.sans(bodySize))
                .italic()
                .foregroundStyle(Ink.secondary)
                .padding(.leading, scale.pt(14))
                .overlay(alignment: .leading) { Rectangle().fill(Ink.hairline).frame(width: 1) }
                .fixedSize(horizontal: false, vertical: true)
        case .rule:
            Rectangle().fill(Ink.hairline).frame(height: 1)
        }
    }

    private func listView(_ items: [(String, String)]) -> some View {
        Grid(alignment: .topLeading, horizontalSpacing: scale.pt(12), verticalSpacing: scale.pt(bodySize * 0.4)) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                GridRow {
                    Text(item.0)
                        .font(scale.mono(bodySize * 0.9))
                        .foregroundStyle(Ink.tertiary)
                        .gridColumnAlignment(.trailing)
                    Text(MarkdownParser.inline(item.1))
                        .font(scale.sans(bodySize))
                        .foregroundStyle(Ink.primary.opacity(0.86))
                        .lineSpacing(scale.pt(bodySize * 0.24))
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func tableView(header: [String], rows: [[String]]) -> some View {
        let columns = max(header.count, rows.map(\.count).max() ?? 0)
        return Grid(alignment: .topLeading, horizontalSpacing: scale.pt(26), verticalSpacing: scale.pt(bodySize * 0.45)) {
            GridRow {
                ForEach(0..<columns, id: \.self) { column in
                    Text(MarkdownParser.inline(column < header.count ? header[column] : ""))
                        .font(scale.sans(bodySize * 0.78, .medium))
                        .foregroundStyle(Ink.tertiary)
                        .textCase(.uppercase)
                        .tracking(0.6)
                        .lineLimit(1)
                }
            }
            Rectangle().fill(Ink.hairline).frame(height: 1).gridCellUnsizedAxes(.horizontal)
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                GridRow {
                    ForEach(0..<columns, id: \.self) { column in
                        Text(MarkdownParser.inline(column < row.count ? row[column] : ""))
                            .font(scale.sans(bodySize * 0.94, column == 0 ? .medium : .regular).monospacedDigit())
                            .foregroundStyle(column == 0 ? Ink.primary : Ink.primary.opacity(0.8))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
        .padding(.vertical, scale.pt(4))
    }
}
