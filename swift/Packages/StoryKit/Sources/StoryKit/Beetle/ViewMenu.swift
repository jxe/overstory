import OverstoryWorkspace
import SwiftUI

extension ViewElement {
    /// What a `Menu` offers when it holds only Buttons and Links, beside each other or in Columns
    /// and Rows: the items of a native menu. Nil when it holds anything else, which needs a panel.
    var menuItems: [ViewElement]? {
        var items: [ViewElement] = []
        for child in children {
            guard case let .element(element) = child else { return nil }
            switch element.type {
            case "Button", "Link": items.append(element)
            case "Column", "Row":
                guard let inside = element.menuItems else { return nil }
                items += inside
            default: return nil
            }
        }
        return items
    }

    /// The SF Symbol its `icon` names (Beetle, "Icons"), or nil when this system has none by that name.
    var symbol: String? {
        guard let name = string("icon"), !name.isEmpty else { return nil }
        #if os(macOS)
        return NSImage(systemSymbolName: name, accessibilityDescription: nil) == nil ? nil : name
        #else
        return UIImage(systemName: name) == nil ? nil : name
        #endif
    }

    /// What VoiceOver calls a `Menu`: its label, or "More" when that is only dots.
    var menuName: String {
        isMoreMenu ? "More" : ViewValue.text(props["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Whether a `Menu`'s label is only dots, which draws as a symbol with no border.
    var isMoreMenu: Bool {
        ViewValue.text(props["label"]).allSatisfy { "….⋯".contains($0) || $0.isWhitespace }
    }
}

/// A `Menu` (Beetle, "Menus"): a native menu of actions, or a panel that stays open while its
/// controls are used.
struct ViewMenu: View {
    let element: ViewElement
    let context: ViewContext
    /// The native menu's action, which outlives the menu, so the button shows how it went.
    @State private var run = ViewActionRun()
    @State private var isOpen = false
    @State private var drafts = ViewFormDrafts()
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var widthClass
    #endif

    private var isSheet: Bool {
        #if os(iOS)
        widthClass == .compact
        #else
        false
        #endif
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Group {
                if let items = element.menuItems {
                    Menu {
                        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                            ViewMenuItem(element: item, context: context, run: run)
                        }
                    } label: { label }
                        .menuStyle(.button)
                        .menuIndicator(.hidden)
                        .fixedSize()
                        .disabled(items.isEmpty || run.isRunning)
                } else {
                    Button { isOpen = true } label: { label }
                        .popover(isPresented: $isOpen, arrowEdge: .bottom) {
                            ViewMenuPanel(element: element, context: panelContext, close: isSheet ? { isOpen = false } : nil)
                                .controlSize(.regular)
                                .presentationCompactAdaptation(.sheet)
                        }
                }
            }
            .modifier(ViewMenuButtonStyle(isMore: element.isMoreMenu))
            .accessibilityLabel(element.menuName)
            if let error = run.error { ViewErrorText(message: error.message) }
        }
    }

    private var label: some View {
        Group {
            if element.isMoreMenu {
                Image(systemName: element.symbol ?? "ellipsis")
                    #if os(iOS)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
                    #endif
            } else {
                ViewIconLabel(symbol: element.symbol) { Text(ViewValue.text(element.props["label"])) }
            }
        }
        .opacity(run.isRunning ? 0.4 : 1)
        .overlay { if run.isRunning { ProgressView().controlSize(.small) } }
    }

    /// Following a link closes the panel first, so it doesn't stay over the page it opens.
    private var panelContext: ViewContext {
        var context = context
        context.drafts = drafts
        let open = context.host.open
        context.host.open = { link in
            isOpen = false
            open(link)
        }
        return context
    }
}

/// A "…" has no border, as in Apple's apps, and on the Mac shows one under the pointer.
private struct ViewMenuButtonStyle: ViewModifier {
    let isMore: Bool

    func body(content: Content) -> some View {
        if isMore {
            #if os(macOS)
            // A native menu takes its size from the control size, and ignores its label's frame.
            content.buttonStyle(.accessoryBar).controlSize(.large)
            #else
            content.buttonStyle(.borderless).tint(.secondary)
            #endif
        } else {
            content.buttonStyle(.bordered)
        }
    }
}

/// What a Button, a Link, a Menu or a Toggle says, with its icon before it when there is one to draw.
struct ViewIconLabel<Title: View>: View {
    let symbol: String?
    /// Whether VoiceOver names the symbol beside the words.
    var readsSymbol = false
    @ViewBuilder let title: Title

    var body: some View {
        if let symbol {
            Label { title } icon: { Image(systemName: symbol).accessibilityHidden(!readsSymbol) }.labelStyle(ViewIconLabelStyle())
        } else {
            title
        }
    }
}

/// An icon on the words' baseline, at their size. A tall symbol reaches past the line instead of
/// making it taller, so buttons beside each other have one height.
private struct ViewIconLabelStyle: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            configuration.icon.padding(.vertical, -3)
            configuration.title
        }
    }
}

private struct ViewMenuItem: View {
    let element: ViewElement
    let context: ViewContext
    let run: ViewActionRun

    var body: some View {
        if element.type == "Link" {
            let to = element.string("to")
            Button { if let to { context.host.open(to) } } label: { label }.disabled(to == nil)
        } else {
            let press = ViewPress(element, context)
            Button { Task { await press.run(run) } } label: { label }.disabled(!press.isEnabled)
        }
    }

    /// The system lays a menu's icons out itself.
    @ViewBuilder
    private var label: some View {
        let title = element.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let symbol = element.symbol {
            Label(title, systemImage: symbol).labelStyle(.titleAndIcon)
        } else {
            Text(title)
        }
    }
}

/// The panel a menu of controls opens.
struct ViewMenuPanel: View {
    let element: ViewElement
    let context: ViewContext
    /// Closes it where nothing beside it does, as in a sheet.
    var close: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let close {
                HStack {
                    Text(element.menuName).font(.headline).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button("Done", action: close)
                }
                .padding([.horizontal, .top], 16)
            }
            ScrollView {
                ViewColumnLayout(spacing: ViewLayoutFacts.Step.medium.points, fills: close != nil) {
                    ViewItems(items: element.children, context: context, container: .column)
                }
                .padding(16)
            }
            .frame(maxHeight: close == nil ? 420 : .infinity)
            .fixedSize(horizontal: false, vertical: close == nil)
        }
        .presentationDetents([.medium, .large])
    }
}
