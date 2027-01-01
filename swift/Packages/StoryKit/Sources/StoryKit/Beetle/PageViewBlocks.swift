import Foundation

/// Which views each of a page's view blocks draws (Beetle, "View blocks in pages"), as the host
/// names them: a block's own element or unnamed view is `#n`, counted down the page, and its
/// named views without parameters go by name. It goes by the shape of the text, as the host's
/// own parser splits declarations: each starts in a line's first column.
public enum PageViewBlocks {
    /// The views each block draws, in order, for the page's `view` blocks from the top.
    public static func names(in sources: [String]) -> [[String]] {
        var unnamed = 0
        return sources.map { source in
            let lines = source.split(whereSeparator: \.isNewline)
            return lines.indices.compactMap { index -> String? in
                let line = lines[index]
                if (line.first == "<" && line.dropFirst().first?.isLetter == true) || line.wholeMatch(of: /view\s*[(:].*/) != nil {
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
