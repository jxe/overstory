import Quagmire
import QuagmireExtras
import SwiftUI

public struct StoryEditorSurface<Footer: View>: View {
    public let binding: StoryDocumentBinding
    public let host: StoryEditorHost
    public let configuration: EditorConfiguration
    public let pinchDictation: EditorPinchDictation?
    public let topOverscrollAction: EditorTopOverscrollAction?
    public let accessories: [EditorAccessory]
    public let accessoryReveal: EditorAccessoryReveal?
    public let readOnly: Bool
    private let footer: Footer
    private var editorPeers: [EditorPeer] = []
    private var tintsPeerRows = false
    private var belowTitle: AnyView?
    private var editorCallouts: [EditorCallout] = []
    private var codeHighlight: @MainActor (String, String?) -> AttributedString? = { _, _ in nil }
    private var codeDrawing: @MainActor (Block) -> AnyView? = { _ in nil }
    private var codeControl: @MainActor (Block) -> AnyView? = { _ in nil }

    /// Others in this document, beside their blocks (presence).
    public func peers(_ values: [EditorPeer], tint: Bool = false) -> Self {
        var copy = self
        copy.editorPeers = values
        copy.tintsPeerRows = tint
        return copy
    }

    /// Quotes drawn as callouts, such as agent tasks.
    public func callouts(_ values: [EditorCallout]) -> Self {
        var copy = self
        copy.editorCallouts = values
        return copy
    }

    /// Code blocks with colored source, or drawn by the app, such as a page's views.
    public func codeBlocks(
        highlight: @escaping @MainActor (String, String?) -> AttributedString?,
        drawing: @escaping @MainActor (Block) -> AnyView?,
        control: @escaping @MainActor (Block) -> AnyView? = { _ in nil }
    ) -> Self {
        var copy = self
        copy.codeHighlight = highlight
        copy.codeDrawing = drawing
        copy.codeControl = control
        return copy
    }

    /// Host content between the page's title and its text.
    public func belowTitle<Content: View>(@ViewBuilder _ content: () -> Content) -> Self {
        var copy = self
        copy.belowTitle = AnyView(content())
        return copy
    }

    public init(
        binding: StoryDocumentBinding,
        host: StoryEditorHost,
        configuration: EditorConfiguration = EditorConfiguration(),
        pinchDictation: EditorPinchDictation? = nil,
        topOverscrollAction: EditorTopOverscrollAction? = nil,
        accessories: [EditorAccessory] = [],
        accessoryReveal: EditorAccessoryReveal? = nil,
        readOnly: Bool = false,
        @ViewBuilder footer: () -> Footer
    ) {
        self.binding = binding
        self.host = host
        self.configuration = configuration
        self.pinchDictation = pinchDictation
        self.topOverscrollAction = topOverscrollAction
        self.accessories = accessories
        self.accessoryReveal = accessoryReveal
        self.readOnly = readOnly
        self.footer = footer()
    }

    public var body: some View {
        #if os(macOS)
        editor
            .focusEffectDisabled()
        #else
        editor
        #endif
    }

    private var editor: some View {
        EditorView(
            document: binding.document,
            state: binding.editorState,
            host: host,
            configuration: configuration,
            pinchDictation: pinchDictation,
            topOverscrollAction: topOverscrollAction,
            readOnly: readOnly
        ) {
            footer
        }
        .accessories(accessories, reveal: accessoryReveal)
        .peers(editorPeers, tint: tintsPeerRows)
        .callouts(editorCallouts)
        .codeBlocks(highlight: codeHighlight, drawing: codeDrawing, control: codeControl)
        .bulletMarkers([.timeRows])
        .hostContent(belowTitle: belowTitle)
        // EditorView keeps its key monitor, commands, undo history and document
        // hooks in @State for the document it first appeared with. A new
        // binding at the same place in the view tree (a page reloaded in place
        // over a replaced provider) must get a fresh editor, never inherit one
        // still attached to the closed document. Its commands and key monitor
        // also hold the host it appeared with, and a reload can bring a new
        // host over the same binding (the page stayed leased elsewhere), so a
        // new host gets a fresh editor too.
        .id(EditorIdentity(binding: ObjectIdentifier(binding), host: ObjectIdentifier(host)))
    }
}

private struct EditorIdentity: Hashable {
    let binding: ObjectIdentifier
    let host: ObjectIdentifier
}

public extension StoryEditorSurface where Footer == EmptyView {
    init(
        binding: StoryDocumentBinding,
        host: StoryEditorHost,
        configuration: EditorConfiguration = EditorConfiguration(),
        pinchDictation: EditorPinchDictation? = nil,
        topOverscrollAction: EditorTopOverscrollAction? = nil,
        accessories: [EditorAccessory] = [],
        accessoryReveal: EditorAccessoryReveal? = nil,
        readOnly: Bool = false
    ) {
        self.init(
            binding: binding,
            host: host,
            configuration: configuration,
            pinchDictation: pinchDictation,
            topOverscrollAction: topOverscrollAction,
            accessories: accessories,
            accessoryReveal: accessoryReveal,
            readOnly: readOnly
        ) { EmptyView() }
    }
}

private extension EditorView {
    func hostContent(belowTitle content: AnyView?) -> Self { if let content { belowTitle { content } } else { self } }
}
