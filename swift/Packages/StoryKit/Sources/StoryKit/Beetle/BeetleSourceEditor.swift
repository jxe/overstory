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

/// Beetle source, colored as it is typed, as tall as its text. Only the text leaves it: colors
/// go on the view's own storage, apart from undo and from text an input method is composing.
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
            storage.beginEditing()
            storage.setAttributes(plain, range: NSRange(location: 0, length: storage.length))
            for token in BeetleSource.tokens(source) {
                storage.addAttribute(.foregroundColor, value: PlatformColor(BeetleSource.color(token.kind)), range: NSRange(token.range, in: source))
            }
            storage.endEditing()
            view.typingAttributes = plain
        }
    }

    fileprivate var attributes: [NSAttributedString.Key: Any] {
        [.font: PlatformFont.monospacedSystemFont(ofSize: fontSize, weight: .regular), .foregroundColor: PlatformColor(foreground)]
    }
}

#if os(macOS)
extension BeetleSourceEditor: NSViewRepresentable {
    public func makeNSView(context: Context) -> NSTextView {
        let storage = NSTextStorage(), layout = NSLayoutManager(), container = NSTextContainer()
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
        guard let width = proposal.width, width.isFinite, width > 0, let container = view.textContainer, let layout = view.layoutManager else { return nil }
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
        let view = SourceTextView(usingTextLayoutManager: false)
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
        context.coordinator.update(view)
        return view
    }

    public func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.parent = self
        context.coordinator.update(view)
    }

    public func sizeThatFits(_ proposal: ProposedViewSize, uiView view: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        return CGSize(width: width, height: ceil(view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
    }

    private final class SourceTextView: UITextView {
        var undo: UndoManager?
        var onSubmit: () -> Void = {}

        override var undoManager: UndoManager? { undo }

        override var keyCommands: [UIKeyCommand]? {
            let submit = UIKeyCommand(title: "Show View", action: #selector(submitSource), input: "\r", modifierFlags: .command)
            submit.wantsPriorityOverSystemBehavior = true
            return (super.keyCommands ?? []) + [submit]
        }

        @objc private func submitSource() { onSubmit() }
    }
}

extension BeetleSourceEditor.Coordinator: UITextViewDelegate {
    public func textViewDidChange(_ view: UITextView) { changed(view) }
    public func textViewDidEndEditing(_: UITextView) { parent.onEnd() }
}

private extension UITextView {
    var sourceText: String {
        get { text ?? "" }
        set { text = newValue }
    }

    var isComposing: Bool { markedTextRange != nil }
}
#endif
