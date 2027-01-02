import Foundation

/// The view a link to a `.beetle` file opens (Beetle, "View addresses"): the one `view` names, or
/// the file's unnamed view, given the rest of the query as its input.
public struct ViewAddress: Equatable, Sendable {
    public var name = ""
    public var input: [String: [String]] = [:]

    public init(query: String?) {
        for pair in query?.split(separator: "&") ?? [] {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map {
                let text = String($0.replacing("+", with: " "))
                return text.removingPercentEncoding ?? text
            }
            let value = parts.count > 1 ? parts[1] : ""
            if parts[0] == "view" { name = value } else { input[parts[0], default: []].append(value) }
        }
    }
}

/// Which views each of a page's view blocks draws (Beetle, "View blocks in pages"), as the host
/// names them: a block's own element or unnamed view is `#n`, counted down the page, and its
/// named views without parameters go by name. It goes by the shape of the text, as the host's
/// own parser splits declarations: each starts in a line's first column.
public enum PageViewBlocks {
    /// Whether a `.beetle` file's text declares an unnamed view.
    public static func hasUnnamedView(_ source: String) -> Bool {
        source.split(whereSeparator: \.isNewline).contains { $0.hasPrefix("view(") && !drawsRows($0) }
    }

    /// Whether a line starts a `view for` a table's rows, which has no name and is no page's own.
    private static func drawsRows(_ line: Substring) -> Bool { line.prefixMatch(of: /view\s*(?:\([^)]*\)\s*for|\sfor)\b/) != nil }

    /// The views each block draws, in order, for the page's `view` blocks from the top.
    public static func names(in sources: [String]) -> [[String]] {
        var unnamed = 0
        return sources.map { source in
            let lines = source.split(whereSeparator: \.isNewline)
            return lines.indices.compactMap { index -> String? in
                let line = lines[index]
                if (line.first == "<" && line.dropFirst().first?.isLetter == true) || (line.wholeMatch(of: /view\s*[(:].*/) != nil && !drawsRows(line)) {
                    unnamed += 1
                    return "#\(unnamed)"
                }
                guard let match = line.wholeMatch(of: /view\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(\s*\))?\s*:\s*(\{?).*/),
                      match.output.2.isEmpty else { return nil }
                // A data view's record can open on the line below; it answers data, which a page doesn't draw.
                let body = lines[(index + 1)...].lazy.map { $0.drop(while: \.isWhitespace) }.first { !$0.isEmpty && !$0.hasPrefix("//") }
                return body?.first == "{" ? nil : String(match.output.1)
            }
        }
    }
}
