import SwiftUI

#if os(macOS)
private typealias PlatformTextView = NSTextView
private typealias PlatformFont = NSFont
private typealias PlatformColor = NSColor
#else
private typealias PlatformTextView = UITextView
private typealias PlatformFont = UIFont
private typealias PlatformColor = UIColor
#endif

private extension NSAttributedString.Key {
    /// On text that takes no room and isn't drawn.
    static let beetleHidden = NSAttributedString.Key("StoryBeetleHidden")
}

/// Beetle source, colored as it is typed, as tall as its text. Only the text leaves it: colors
/// go on the view's own storage, apart from undo and from text an input method is composing.
///
/// The notes beside a view's elements line up, with a line drawn where each has its `|`, whatever
/// spaces are typed before them. Where there is no room for a margin, a note is its first word at
/// the end of its line, and all of it once the caret is in it.
public struct BeetleSourceEditor {
    let text: String
    let isEditable: Bool
    let fontSize: CGFloat
    let foreground: Color
    let onChange: @MainActor (String) -> Void
    let onEnd: @MainActor () -> Void
    let onSubmit: @MainActor () -> Void

    /// - Parameters:
    ///   - text: What it shows. Text that differs from what it has replaces it, and ends its undo.
    ///   - onEnd: The caret left.
    ///   - onSubmit: Command-Return.
    public init(text: String, isEditable: Bool, fontSize: CGFloat = 14, foreground: Color = .primary,
                onChange: @escaping @MainActor (String) -> Void, onEnd: @escaping @MainActor () -> Void, onSubmit: @escaping @MainActor () -> Void) {
        self.text = text
        self.isEditable = isEditable
        self.fontSize = fontSize
        self.foreground = foreground
        self.onChange = onChange
        self.onEnd = onEnd
        self.onSubmit = onSubmit
    }

    @MainActor public func makeCoordinator() -> Coordinator { Coordinator(self) }

    @MainActor public final class Coordinator: NSObject {
        fileprivate var parent: BeetleSourceEditor
        /// Its own, so that text replaced from outside never meets undo steps for other text.
        fileprivate let undo = UndoManager()
        fileprivate let layout = BeetleLayoutManager()
        /// Kept here: a view made with a container of its own keeps neither this nor the layout manager.
        fileprivate let storage = NSTextStorage()
        private var margin = BeetleMargin("")
        private var hidden: [NSRange] = []
        /// The width the margin was last laid out for, in columns.
        private var width = 0

        fileprivate init(_ parent: BeetleSourceEditor) { self.parent = parent }

        fileprivate func update(_ view: PlatformTextView) {
            view.isEditable = parent.isEditable
            guard view.sourceText != parent.text, !view.isComposing else { return }
            let selection = view.selectedRange
            view.sourceText = parent.text
            undo.removeAllActions()
            let length = (parent.text as NSString).length
            let start = min(selection.location, length)
            view.selectedRange = NSRange(location: start, length: min(selection.length, length - start))
            color(view)
        }

        fileprivate func changed(_ view: PlatformTextView) {
            color(view)
            if view.sourceText != parent.text { parent.onChange(view.sourceText) }
        }

        fileprivate func color(_ view: PlatformTextView) {
            guard !view.isComposing else { return }
            let source = view.sourceText, storage: NSTextStorage? = view.textStorage
            guard let storage else { return }
            let plain = parent.attributes
            margin = BeetleMargin(source)
            storage.beginEditing()
            storage.setAttributes(plain, range: NSRange(location: 0, length: storage.length))
            for token in BeetleSource.tokens(source) {
                let range = NSRange(token.range, in: source)
                storage.addAttribute(.foregroundColor, value: PlatformColor(BeetleSource.color(token)), range: range)
                // As wide as the rest, since every letter of the font is.
                if BeetleSource.isStrong(token) { storage.addAttribute(.font, value: parent.strongFont, range: range) }
            }
            lineUp(storage, selection: view.selectedRange)
            storage.endEditing()
            view.typingAttributes = plain
        }

        /// Lays the notes out again when the view's width or its caret calls for it.
        fileprivate func settle(_ view: PlatformTextView, width points: CGFloat? = nil) {
            let columns = points.map { max(1, Int($0 / parent.advance)) } ?? width
            guard !view.isComposing else { return }
            if columns == width {
                guard !hidden.isEmpty || isNarrow, hiddenRanges(view.selectedRange) != hidden else { return }
            }
            width = columns
            guard !margin.columns.isEmpty else { return }
            color(view)
            // Its height changed with what is hidden.
            view.invalidateIntrinsicContentSize()
        }

        private func isNarrow(_ column: BeetleMargin.Column) -> Bool { width > 0 && column.place + min(column.longest, 28) > width }
        private var isNarrow: Bool { margin.columns.contains(where: isNarrow) }

        private func hiddenRanges(_ selection: NSRange) -> [NSRange] {
            margin.columns.filter(isNarrow).flatMap { BeetleMargin.hidden($0, selection: selection) }
        }

        private func lineUp(_ storage: NSTextStorage, selection: NSRange) {
            let advance = parent.advance
            layout.rules = []
            hidden = hiddenRanges(selection)
            for column in margin.columns {
                let isNarrow = isNarrow(column)
                for note in column.notes {
                    // Spreads the spaces before the note so that it starts in its column.
                    var place = column.place
                    let spaces = NSRange(location: note.left, length: note.bar - note.left)
                    let isShown = !hidden.contains { NSIntersectionRange($0, NSRange(location: note.bar, length: 1)).length > 0 }
                    if isNarrow {
                        // Shown whole, a note follows what it is beside, and its other lines are indented: as
                        // typed, the spaces before them would fill lines of their own.
                        place = isShown ? (note.width == 0 ? 4 : note.width + 2) : max(note.width + 1, width - (note.word?.length ?? 0) - 1)
                    }
                    if spaces.length > 0 {
                        let room = max(place - note.width, note.width == 0 ? 0 : 1)
                        storage.addAttribute(.kern, value: CGFloat(room - spaces.length) * advance / CGFloat(spaces.length), range: spaces)
                    }
                    if !isNarrow || isShown {
                        let paragraph = NSMutableParagraphStyle()
                        paragraph.headIndent = CGFloat(isNarrow ? 8 : place + 4) * advance
                        storage.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: note.line, length: note.end - note.line))
                    }
                    let isLine = !isNarrow && note.width + 2 <= place && spaces.length > 0
                    storage.addAttribute(.foregroundColor, value: isLine ? PlatformColor.clear : PlatformColor(Color.secondary), range: NSRange(location: note.bar, length: 1))
                }
                if !isNarrow { layout.rules.append((column.range, (CGFloat(column.place) + 0.5) * advance)) }
            }
            for range in hidden { storage.addAttribute(.beetleHidden, value: true, range: range) }
        }
    }

    private var font: PlatformFont { .monospacedSystemFont(ofSize: fontSize, weight: .regular) }
    fileprivate var strongFont: PlatformFont { .monospacedSystemFont(ofSize: fontSize, weight: .semibold) }
    /// A column's width.
    fileprivate var advance: CGFloat { ("0" as NSString).size(withAttributes: [.font: font]).width }

    fileprivate var attributes: [NSAttributedString.Key: Any] { [.font: font, .foregroundColor: PlatformColor(foreground)] }
}

/// Draws the line between a view's elements and their notes, and leaves out hidden text.
private final class BeetleLayoutManager: NSLayoutManager, NSLayoutManagerDelegate {
    /// The lines each margin runs beside, and how far from the left it is.
    var rules: [(range: NSRange, x: CGFloat)] = []

    override init() {
        super.init()
        delegate = self
    }

    @available(*, unavailable) required init?(coder _: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func drawBackground(forGlyphRange glyphs: NSRange, at origin: CGPoint) {
        super.drawBackground(forGlyphRange: glyphs, at: origin)
        for rule in rules {
            let lines = glyphRange(forCharacterRange: rule.range, actualCharacterRange: nil)
            guard NSIntersectionRange(lines, glyphs).length > 0, lines.length > 0 else { continue }
            let first = lineFragmentRect(forGlyphAt: lines.location, effectiveRange: nil)
            let last = lineFragmentRect(forGlyphAt: NSMaxRange(lines) - 1, effectiveRange: nil)
            let line = CGRect(x: origin.x + rule.x, y: origin.y + first.minY, width: 1, height: last.maxY - first.minY)
            PlatformColor(Color.secondary.opacity(0.35)).setFill()
            #if os(macOS)
            line.fill()
            #else
            UIRectFill(line)
            #endif
        }
    }

    func layoutManager(_: NSLayoutManager, shouldGenerateGlyphs glyphs: UnsafePointer<CGGlyph>, properties: UnsafePointer<NSLayoutManager.GlyphProperty>,
                       characterIndexes: UnsafePointer<Int>, font: PlatformFont, forGlyphRange range: NSRange) -> Int {
        guard let storage = textStorage, range.length > 0 else { return 0 }
        let first = characterIndexes[0], last = characterIndexes[range.length - 1]
        guard first <= last, last < storage.length else { return 0 }
        var hidden: [NSRange] = []
        storage.enumerateAttribute(.beetleHidden, in: NSRange(location: first, length: last - first + 1)) { value, found, _ in if value != nil { hidden.append(found) } }
        guard !hidden.isEmpty else { return 0 } // as it would
        var changed = Array(UnsafeBufferPointer(start: properties, count: range.length))
        for index in changed.indices where hidden.contains(where: { NSLocationInRange(characterIndexes[index], $0) }) { changed[index] = .null }
        changed.withUnsafeBufferPointer { setGlyphs(glyphs, properties: $0.baseAddress!, characterIndexes: characterIndexes, font: font, forGlyphRange: range) }
        return range.length
    }
}

#if os(macOS)
extension BeetleSourceEditor: NSViewRepresentable {
    public func makeNSView(context: Context) -> NSTextView {
        let storage = context.coordinator.storage, layout = context.coordinator.layout, container = NSTextContainer()
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        let view = SourceTextView(frame: .zero, textContainer: container)
        view.onSubmit = { [coordinator = context.coordinator] in coordinator.parent.onSubmit() }
        view.delegate = context.coordinator
        view.textContainerInset = .zero
        view.drawsBackground = false
        view.isRichText = false
        view.allowsUndo = true
        view.isVerticallyResizable = false
        view.isHorizontallyResizable = false
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.isAutomaticLinkDetectionEnabled = false
        view.isAutomaticDataDetectionEnabled = false
        view.isContinuousSpellCheckingEnabled = false
        view.isGrammarCheckingEnabled = false
        view.smartInsertDeleteEnabled = false
        view.inlinePredictionType = .no
        view.writingToolsBehavior = .none
        view.setAccessibilityLabel("View source")
        context.coordinator.update(view)
        return view
    }

    public func updateNSView(_ view: NSTextView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update(view)
    }

    public func sizeThatFits(_ proposal: ProposedViewSize, nsView view: NSTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        context.coordinator.settle(view, width: width)
        guard let container = view.textContainer, let layout = view.layoutManager else { return nil }
        if container.size.width != width { container.size = CGSize(width: width, height: .greatestFiniteMagnitude) }
        layout.ensureLayout(for: container)
        let line = layout.defaultLineHeight(for: .monospacedSystemFont(ofSize: fontSize, weight: .regular))
        return CGSize(width: width, height: ceil(max(layout.usedRect(for: container).maxY, layout.extraLineFragmentRect.maxY, line)))
    }

    private final class SourceTextView: NSTextView {
        var onSubmit: () -> Void = {}

        override func performKeyEquivalent(with event: NSEvent) -> Bool {
            let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
            // 36 and 76 are Return and the keypad's Enter.
            guard modifiers == .command, event.keyCode == 36 || event.keyCode == 76, window?.firstResponder === self else {
                return super.performKeyEquivalent(with: event)
            }
            onSubmit()
            return true
        }
    }
}

extension BeetleSourceEditor.Coordinator: NSTextViewDelegate {
    public func textDidChange(_ notification: Notification) {
        if let view = notification.object as? NSTextView { changed(view) }
    }

    public func textDidEndEditing(_: Notification) { parent.onEnd() }

    public func textViewDidChangeSelection(_ notification: Notification) {
        if let view = notification.object as? NSTextView { settle(view) }
    }

    public func undoManager(for _: NSTextView) -> UndoManager? { undo }
}

private extension NSTextView {
    var sourceText: String {
        get { string }
        set { string = newValue }
    }

    var isComposing: Bool { hasMarkedText() }
}
#else
extension BeetleSourceEditor: UIViewRepresentable {
    public func makeUIView(context: Context) -> UITextView {
        let storage = context.coordinator.storage, container = NSTextContainer()
        container.widthTracksTextView = true
        context.coordinator.layout.addTextContainer(container)
        storage.addLayoutManager(context.coordinator.layout)
        let view = SourceTextView(frame: .zero, textContainer: container)
        view.undo = context.coordinator.undo
        view.onSubmit = { [coordinator = context.coordinator] in coordinator.parent.onSubmit() }
        view.delegate = context.coordinator
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.backgroundColor = .clear
        view.isScrollEnabled = false
        view.autocorrectionType = .no
        view.autocapitalizationType = .none
        view.spellCheckingType = .no
        view.smartQuotesType = .no
        view.smartDashesType = .no
        view.smartInsertDeleteType = .no
        view.inlinePredictionType = .no
        view.writingToolsBehavior = .none
        view.accessibilityLabel = "View source"
        let tap = UITapGestureRecognizer(target: view, action: #selector(SourceTextView.placeCaret))
        tap.cancelsTouchesInView = false
        tap.delegate = view
        view.addGestureRecognizer(tap)
        context.coordinator.update(view)
        return view
    }

    public func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update(view)
    }

    public func sizeThatFits(_ proposal: ProposedViewSize, uiView view: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        context.coordinator.settle(view, width: width)
        return CGSize(width: width, height: ceil(view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
    }

    private final class SourceTextView: UITextView, UIGestureRecognizerDelegate {
        var undo: UndoManager?
        var onSubmit: () -> Void = {}

        override var undoManager: UndoManager? { undo }

        override var keyCommands: [UIKeyCommand]? {
            let submit = UIKeyCommand(title: "Show View", action: #selector(submitSource), input: "\r", modifierFlags: .command)
            submit.wantsPriorityOverSystemBehavior = true
            return (super.keyCommands ?? []) + [submit]
        }

        @objc private func submitSource() { onSubmit() }

        /// A tap in text that can't be edited places no caret of its own, and a note opens by one.
        @objc func placeCaret(_ tap: UITapGestureRecognizer) {
            guard !isEditable, let place = closestPosition(to: tap.location(in: self)) else { return }
            selectedRange = NSRange(location: offset(from: beginningOfDocument, to: place), length: 0)
        }

        func gestureRecognizer(_: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith _: UIGestureRecognizer) -> Bool { true }
    }
}

extension BeetleSourceEditor.Coordinator: UITextViewDelegate {
    public func textViewDidChange(_ view: UITextView) { changed(view) }
    public func textViewDidEndEditing(_: UITextView) { parent.onEnd() }
    public func textViewDidChangeSelection(_ view: UITextView) { settle(view) }
}

private extension UITextView {
    var sourceText: String {
        get { text ?? "" }
        set { text = newValue }
    }

    var isComposing: Bool { markedTextRange != nil }
}
#endif
