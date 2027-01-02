import Foundation
import SwiftUI

/// Markdown a view draws (`<Markdown source=…>`), as one run of text, so that a view can keep it
/// to a number of lines. Headings read as bold lines and list items have their bullets.
public enum ViewMarkdown {
    public static func text(_ source: String) -> AttributedString {
        var result = AttributedString()
        for (index, line) in source.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).enumerated() {
            if index > 0 { result += AttributedString("\n") }
            // Most lines are neither, and are told by their first character.
            guard let first = line.first(where: { !$0.isWhitespace }), "#-*+".contains(first) else {
                result += inline(line)
                continue
            }
            if let heading = line.wholeMatch(of: /#{1,6}\s+(.*)/) {
                var text = inline(heading.output.1)
                text.font = .body.bold()
                result += text
            } else if let item = line.wholeMatch(of: /(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)/) {
                let mark = item.output.2.map { $0 == " " ? "☐" : "☑" } ?? "•"
                result += AttributedString(item.output.1 + mark + " ") + inline(item.output.3)
            } else {
                result += inline(line)
            }
        }
        return result
    }

    private static func inline(_ text: Substring) -> AttributedString {
        (try? AttributedString(markdown: String(text), options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }
}
