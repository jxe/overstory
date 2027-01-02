import CoreGraphics
import OverstoryWorkspace
import SwiftUI

/// What an element's layout attributes say (Beetle, "Element types and layout"), before
/// anything is drawn. Conformance checks read these.
public struct ViewLayoutFacts: Equatable, Sendable {
    public enum Step: String, Sendable {
        case none, small, medium, large

        var points: CGFloat {
            switch self {
            case .none: 0
            case .small: 4
            case .medium: 8
            case .large: 16
            }
        }
    }

    /// Where a child sits across its container's flow.
    public enum Placement: Sendable { case start, center, end, stretch }

    public var spacing: Step
    public var padding: Step
    public var placement: Placement
    /// The share of the space left along the flow; 0 takes none.
    public var grow: Double
    /// In `em` of the reader's body text.
    public var minWidth: Double?
    public var maxWidth: Double?
    /// How wide a `Card` is that doesn't say.
    static let cardWidth = 20.0
    /// The role a view names, when this client knows it.
    public var role: Role?

    public enum Role: String, Sendable { case heading, secondary, card, tag }

    /// `inRow`: whether the element's container is a `Row`, where `top`, `center` and
    /// `bottom` place it, rather than a `Column`, where `left`, `center` and `right` do.
    public init(_ element: ViewElement, inRow: Bool) {
        spacing = element.string("spacing").flatMap(Step.init) ?? .medium
        padding = element.string("padding").flatMap(Step.init) ?? .none
        placement = if element.flag("stretch") { .stretch }
            else if element.flag("center") { .center }
            else if element.flag(inRow ? "top" : "left") { .start }
            else if element.flag(inRow ? "bottom" : "right") { .end }
            else { inRow ? .center : .start }
        grow = switch element.props["grow"] {
        case .bool(true)?: 1
        case let .number(share)? where share > 0 && share.isFinite: share
        default: 0
        }
        minWidth = Self.ems(element.string("minWidth"))
        maxWidth = Self.ems(element.string("maxWidth"))
        role = element.string("style").flatMap(Role.init)
        if element.type == "Card" {
            role = .card
            if element.props["minWidth"] == nil, element.props["maxWidth"] == nil { (minWidth, maxWidth) = (Self.cardWidth, Self.cardWidth) }
            if inRow, !["top", "center", "bottom", "stretch"].contains(where: element.flag) { placement = .start }
        }
    }

    private static func ems(_ text: String?) -> Double? {
        guard let text, text.hasSuffix("em"), let value = Double(text.dropLast(2)), value >= 0, value.isFinite else { return nil }
        return value
    }
}

/// How a `List` or `Rows` is drawn: as the client's own list when every cell is one of the native
/// kinds, and otherwise whole, as columns and rows ("Editable lists").
public struct ViewRows: Equatable, Sendable {
    public struct Group: Equatable, Sendable {
        /// The value a `Rows`'s lines are grouped by; nil for an ungrouped list.
        public var value: JSONValue?
        /// What is above the lines: a `Section`'s heading, or what a list with no lines says.
        public var heading: [ViewTreeItem] = []
        /// Whether it is a `Section` with a heading.
        public var isHeaded = false
        /// What a `Section` gives the lines that move to it, by the action that moves them.
        public var takes: [String: JSONValue] = [:]
        public var lines: [ViewElement]
    }

    public static let nativeCells: Set<String> = ["Bullet", "Text", "Link", "People", "Count", "Date", "Markdown", "Image", "Menu"]

    public var groups: [Group]
    public var isNative: Bool

    /// A `List`'s lines: each `Section`'s in a group of its own, and those between them together.
    private static func groups(_ items: [ViewTreeItem]) -> [Group] {
        var groups: [Group] = []
        var isOpen = false
        for item in items {
            if case let .element(section) = item, section.type == "Section" {
                var inside = Self.groups(section.children)
                if section.isHeaded { inside[0].isHeaded = true }
                if case let .object(takes)? = section.props["takes"] { for index in inside.indices { inside[index].takes = takes } }
                groups += inside
                isOpen = false
                continue
            }
            let line: ViewElement? = if case let .element(row) = item, row.type == "Row" { row } else { nil }
            if !isOpen || (line == nil && !groups[groups.count - 1].lines.isEmpty) { groups.append(Group(lines: [])) }
            if let line { groups[groups.count - 1].lines.append(line) } else { groups[groups.count - 1].heading.append(item) }
            isOpen = true
        }
        return groups
    }

    /// What moves `line` of the group at `index` to the one at `other`; nil when it can't go there.
    func move(_ line: ViewElement, from index: Int, to other: Int) -> ViewAction? {
        guard groups.indices.contains(index), groups.indices.contains(other), let action = ViewAction(line.props["move"]),
              case let .object(fields)? = line.props["move"], case let .string(fills)? = fields["fills"],
              let value = groups[other].takes[action.name], value != groups[index].takes[action.name] else { return nil }
        return action.giving(value, as: fills)
    }

    public init(_ element: ViewElement) {
        let children = element.elements
        if element.type == "List" {
            groups = Self.groups(element.children)
        } else if children.contains(where: { $0.type == "#group" }) {
            groups = children.filter { $0.type == "#group" }.map { group in
                Group(value: group.props["value"] ?? .null, lines: group.elements.filter { $0.type == "#row" })
            }
        } else {
            groups = [Group(value: nil, lines: children.filter { $0.type == "#row" })]
        }
        isNative = groups.allSatisfy { group in
            group.lines.allSatisfy { line in
                line.children.allSatisfy { cell in
                    guard case let .element(cell) = cell else { return false }
                    return Self.nativeCells.contains(cell.type) && !cell.flag("editable")
                        // A portrait fits in a line; a picture doesn't.
                        && (cell.type != "Image" || cell.props["person"] != nil)
                }
            }
        }
    }
}

/// Lines of a wrapping row: which children sit on each, and how wide each child is.
struct FlowLines: Equatable {
    struct Line: Equatable {
        var items: Range<Int>
        var widths: [CGFloat]
    }

    var lines: [Line] = []

    /// Children go on a line while they fit at their own width; the growing ones then
    /// share what is left of it. A child wider than the row gets the row's width.
    init(widths ideal: [CGFloat], grow: [Double], spacing: CGFloat, available: CGFloat) {
        var start = 0
        while start < ideal.count {
            var used = min(ideal[start], available)
            var end = start + 1
            // Half a point of slack: text measured at its own width can round up.
            while end < ideal.count, used + spacing + ideal[end] <= available + 0.5 {
                used += spacing + ideal[end]
                end += 1
            }
            var widths = ideal[start..<end].map { min($0, available) }
            let shares = grow[start..<end].reduce(0, +)
            if shares > 0, available.isFinite, used < available {
                for index in start..<end { widths[index - start] += (available - used) * grow[index] / shares }
            }
            lines.append(Line(items: start..<end, widths: widths))
            start = end
        }
    }
}

struct ViewFlowItem: LayoutValueKey, Equatable {
    static let defaultValue = ViewFlowItem()
    var grow: Double = 0
    var placement = ViewLayoutFacts.Placement.start
    /// Whether it is a `Section` with a heading, which has more space around it.
    var isHeaded = false
    /// On the last child of a list drawn gradually: how many more are to come after it. Its
    /// container leaves room for them, or the page would change height under the reader.
    var rest = 0

    /// The room for `rest` more, each about as tall as the last of `drawn`, or `perLine` of them as tall as one.
    static func room(for rest: Int, after drawn: some Sequence<CGFloat>, spacing: CGFloat, perLine: Double = 1) -> CGFloat {
        let last = Array(drawn.suffix(12))
        guard rest > 0, !last.isEmpty else { return 0 }
        let each = last.reduce(0, +) / CGFloat(last.count) + spacing
        return (CGFloat(rest) / CGFloat(max(1, perLine))).rounded(.up) * each
    }
}

/// A `Row`: children side by side, wrapping, each placed across its line.
struct ViewRowLayout: Layout {
    var spacing: CGFloat
    /// Whether the row takes all the width it is offered.
    var fills: Bool

    private func lines(_ subviews: Subviews, width: CGFloat?) -> FlowLines {
        FlowLines(widths: subviews.map { $0.sizeThatFits(.unspecified).width },
                  grow: subviews.map { $0[ViewFlowItem.self].grow },
                  spacing: spacing, available: width ?? .infinity)
    }

    private func height(_ line: FlowLines.Line, _ subviews: Subviews) -> CGFloat {
        zip(line.items, line.widths).map { subviews[$0].sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }.max() ?? 0
    }

    private func room(_ subviews: Subviews, _ lines: [FlowLines.Line], _ heights: [CGFloat]) -> CGFloat {
        let rest = subviews.last?[ViewFlowItem.self].rest ?? 0
        guard rest > 0 else { return 0 }
        return ViewFlowItem.room(for: rest, after: heights, spacing: spacing, perLine: Double(subviews.count - 1) / Double(max(1, lines.count)))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let flow = lines(subviews, width: proposal.width)
        let content = flow.lines.map { $0.widths.reduce(0, +) + spacing * CGFloat($0.items.count - 1) }.max() ?? 0
        let width = if fills, let offered = proposal.width, offered.isFinite { max(offered, content) } else { content }
        let heights = flow.lines.map { height($0, subviews) }
        return CGSize(width: width, height: heights.reduce(0, +) + spacing * CGFloat(max(0, heights.count - 1)) + room(subviews, flow.lines, heights))
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let flow = lines(subviews, width: bounds.width)
        let isWhole = (subviews.last?[ViewFlowItem.self].rest ?? 0) == 0
        var y = bounds.minY
        for line in flow.lines {
            // A row given more height than it needs, as a stretched one is, gives it to its only line.
            let height = flow.lines.count == 1 && isWhole ? max(height(line, subviews), bounds.height) : height(line, subviews)
            var x = bounds.minX
            for (index, width) in zip(line.items, line.widths) {
                let (anchor, offset): (UnitPoint, CGFloat) = switch subviews[index][ViewFlowItem.self].placement {
                case .start, .stretch: (.topLeading, 0)
                case .center: (.leading, height / 2)
                case .end: (.bottomLeading, height)
                }
                let stretched = subviews[index][ViewFlowItem.self].placement == .stretch
                subviews[index].place(at: CGPoint(x: x, y: y + offset), anchor: anchor,
                                      proposal: ProposedViewSize(width: width, height: stretched ? height : nil))
                x += width + spacing
            }
            y += height + spacing
        }
    }
}

/// A `Section` or `Card`: children top to bottom, each placed across the column.
struct ViewColumnLayout: Layout {
    static let aroundHeaded: CGFloat = 8
    var spacing: CGFloat
    /// Whether the column takes all the width it is offered.
    var fills: Bool

    private func sizes(_ subviews: Subviews, width: CGFloat?) -> [CGSize] {
        subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)) }
    }

    /// The space above the child at `index`.
    private func space(above index: Int, _ subviews: Subviews) -> CGFloat {
        guard index > 0 else { return 0 }
        return spacing + (subviews[index].isHeaded ? Self.aroundHeaded : 0) + (subviews[index - 1].isHeaded ? Self.aroundHeaded : 0)
    }

    private func spaces(_ subviews: Subviews) -> CGFloat { subviews.indices.map { space(above: $0, subviews) }.reduce(0, +) }

    private func room(_ subviews: Subviews, _ heights: [CGFloat]) -> CGFloat {
        ViewFlowItem.room(for: subviews.last?[ViewFlowItem.self].rest ?? 0, after: heights.dropLast(), spacing: spacing)
    }

    /// The column's width: what it is offered when it fills, and else its widest child's. A
    /// stretched child doesn't widen the column past its own content.
    private func width(_ subviews: Subviews, offered: CGFloat?) -> CGFloat {
        if fills, let offered, offered.isFinite { return offered }
        return subviews.map { subview in
            let fitted = subview.sizeThatFits(ProposedViewSize(width: offered, height: nil)).width
            guard subview[ViewFlowItem.self].placement == .stretch else { return fitted }
            return min(fitted, subview.sizeThatFits(.unspecified).width)
        }.max() ?? 0
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        let width = width(subviews, offered: proposal.width)
        let heights = sizes(subviews, width: proposal.width == nil ? nil : width).map(\.height)
        let content = heights.reduce(0, +) + spaces(subviews) + room(subviews, heights)
        let grows = subviews.contains { $0[ViewFlowItem.self].grow > 0 }
        let height = if grows, let offered = proposal.height, offered.isFinite { max(offered, content) } else { content }
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        let heights = sizes(subviews, width: bounds.width).map(\.height)
        let shares = subviews.map { $0[ViewFlowItem.self].grow }
        let total = shares.reduce(0, +)
        let left = max(0, bounds.height - room(subviews, heights) - heights.reduce(0, +) - spaces(subviews))
        var y = bounds.minY
        for (index, subview) in subviews.enumerated() {
            y += space(above: index, subviews)
            let (anchor, x): (UnitPoint, CGFloat) = switch subview[ViewFlowItem.self].placement {
            case .start, .stretch: (.topLeading, bounds.minX)
            case .center: (.top, bounds.midX)
            case .end: (.topTrailing, bounds.maxX)
            }
            let height = heights[index] + (total > 0 ? left * shares[index] / total : 0)
            subview.place(at: CGPoint(x: x, y: y), anchor: anchor,
                          proposal: ProposedViewSize(width: bounds.width, height: shares[index] > 0 ? height : nil))
            y += height
        }
    }
}

private extension LayoutSubview {
    var isHeaded: Bool { self[ViewFlowItem.self].isHeaded }
}

/// `minWidth` and `maxWidth`: bounds on the width, without taking more than the content needs.
/// Neither takes more than the element is offered, so one with a `minWidth` shrinks where
/// there is less room than that.
struct ViewWidthBounds: Layout {
    var minimum: CGFloat?
    var maximum: CGFloat?

    private func bounded(_ width: CGFloat, offered: CGFloat?) -> CGFloat {
        min(max(min(width, maximum ?? .infinity), minimum ?? 0), offered ?? .infinity)
    }

    private func proposal(_ proposal: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: proposal.width.map { bounded($0, offered: $0) } ?? maximum, height: proposal.height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache _: inout ()) -> CGSize {
        guard let only = subviews.first else { return .zero }
        // With no width offered, content narrower than the maximum keeps its own width. Only then is
        // it measured at that width, as measuring a card's text twice shows in a long list.
        if proposal.width == nil, minimum == nil || minimum != maximum {
            let own = only.sizeThatFits(.unspecified)
            if own.width <= maximum ?? .infinity { return CGSize(width: bounded(own.width, offered: nil), height: own.height) }
        }
        let size = only.sizeThatFits(self.proposal(proposal))
        return CGSize(width: bounded(size.width, offered: proposal.width), height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal _: ProposedViewSize, subviews: Subviews, cache _: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}
