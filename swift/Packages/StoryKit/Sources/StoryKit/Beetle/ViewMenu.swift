import OverstoryWorkspace
import SwiftUI

extension ViewElement {
    /// What a `Menu` offers when it holds only Buttons and Links, beside each other or in Sections
    /// and Rows: the items of a native menu. Nil when it holds anything else, which needs a panel.
    var menuItems: [ViewElement]? {
        var items: [ViewElement] = []
        for child in children {
            guard case let .element(element) = child else { return nil }
            switch element.type {
            case "Button", "Link": items.append(element)
            case "Section", "Column", "Row":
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

    /// What VoiceOver calls a `Toggle` or `Menu` with an icon: the symbol's own name and then its
    /// words, which are often only a count.
    var spokenWithSymbol: String {
        let words = type == "Menu" ? menuName : text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let symbol else { return words }
        #if os(macOS)
        let name = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.accessibilityDescription
        #else
        let name = UIImage(systemName: symbol)?.accessibilityLabel
        #endif
        return [name, words].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", ")
    }

    /// What VoiceOver calls a `Menu`: its label, or "More" when that is only dots.
    var menuName: String {
        isMoreMenu ? "More" : ViewValue.text(props["label"]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Whether a `Menu`'s label is only dots, which draws as a symbol with no border.
    var isMoreMenu: Bool {
        ViewValue.text(props["label"]).allSatisfy { "….⋯".contains($0) || $0.isWhitespace }
    }

    /// Whether a `Menu` has no border and is quieter than the text around it, as one with an icon is.
    var isQuietMenu: Bool { !isMoreMenu && !(string("icon") ?? "").isEmpty }

    /// The number a `Toggle`'s or `Menu`'s words are, when they are nothing else.
    var count: Int? {
        let words = type == "Menu" ? menuName : text.trimmingCharacters(in: .whitespacesAndNewlines)
        return words.allSatisfy(\.isNumber) ? Int(words) : nil
    }

    /// What a `Menu`'s panel is titled where it has a bar of its own. A count says nothing there.
    var panelTitle: String? { menuName.contains(where: \.isLetter) ? menuName : nil }

    /// Whether it draws the tag it is styled as, since all of that tag takes the click.
    var drawsOwnTag: Bool { type == "Link" || (type == "Picker" && readsAsValue) }

    /// Whether a `Picker` has nothing between its tags, and so reads as its value.
    var readsAsValue: Bool {
        children.allSatisfy { child in
            guard case let .text(text) = child else { return false }
            return text.allSatisfy(\.isWhitespace)
        }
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
            button
                .modifier(ViewMenuButtonStyle(isMore: element.isMoreMenu, isQuiet: element.isQuietMenu, isCount: element.count != nil))
                .accessibilityLabel(element.isQuietMenu ? element.spokenWithSymbol : element.menuName)
                .accessibilityAddTraits(element.isQuietMenu && element.flag("on") ? .isSelected : [])
                .opacity(run.isRunning ? 0.4 : 1)
                .overlay { if run.isRunning { ProgressView().controlSize(.small) } }
            if let error = run.error { ViewErrorText(message: error.message) }
        }
    }

    /// Each label is given to the menu whole: iOS draws no border for one with a choice inside it.
    @ViewBuilder
    private var button: some View {
        let title = ViewValue.text(element.props["label"])
        if element.isMoreMenu {
            opener {
                Image(systemName: element.symbol ?? "ellipsis")
                    #if os(iOS)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
                    #endif
            }
        } else if element.isQuietMenu {
            if let symbol = element.symbol {
                opener { ViewLitLabel(symbol: symbol, isOn: element.flag("on"), count: element.count) { Text(title) } }
            } else {
                opener { ViewQuietLabel { Text(title) } }
            }
        } else {
            opener { Text(title) }
        }
    }

    @ViewBuilder
    private func opener(@ViewBuilder label: () -> some View) -> some View {
        let label = label()
        if let items = element.menuItems {
            Menu {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    ViewMenuItem(element: item, context: context, run: run)
                }
            } label: { label }
                .menuStyle(.button)
                .menuIndicator(showsIndicator ? .visible : .hidden)
                .fixedSize()
                .disabled(items.isEmpty || run.isRunning)
        } else {
            Button { isOpen = true } label: {
                if showsIndicator {
                    // As the system draws on its own menus, which a panel isn't.
                    HStack(spacing: 10) {
                        label
                        Image(systemName: "chevron.down").imageScale(.small).font(.caption2.weight(.bold)).accessibilityHidden(true)
                    }
                } else {
                    label
                }
            }
            .popover(isPresented: $isOpen, arrowEdge: .bottom) {
                ViewMenuPanel(element: element, context: panelContext, close: isSheet ? { isOpen = false } : nil)
                    .controlSize(.regular)
                    .presentationCompactAdaptation(.sheet)
            }
        }
    }

    /// Whether the button points down, as the Mac's pull-down buttons do. An ellipsis says it already, and a quiet one has no room for it.
    private var showsIndicator: Bool {
        #if os(macOS)
        !element.isMoreMenu && !element.isQuietMenu
        #else
        false
        #endif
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

/// A "…" has no border, as in Apple's apps, and on the Mac shows one under the pointer. One with an
/// icon never has.
private struct ViewMenuButtonStyle: ViewModifier {
    let isMore: Bool
    let isQuiet: Bool
    let isCount: Bool

    func body(content: Content) -> some View {
        if isMore {
            #if os(macOS)
            // A native menu takes its size from the control size, and ignores its label's frame.
            content.buttonStyle(.accessoryBar).controlSize(.large)
            #else
            content.buttonStyle(.borderless).tint(.secondary)
            #endif
        } else if isQuiet {
            content.viewQuietButton().padding(.trailing, isCount ? ViewQuietButtonStyle.roomAfterCount : 0)
        } else {
            content.buttonStyle(.bordered)
        }
    }
}

/// What a Button, a Link, a Menu or a Toggle says, with its icon before it when there is one to draw.
struct ViewIconLabel<Title: View>: View {
    let symbol: String?
    @ViewBuilder let title: Title

    var body: some View {
        if let symbol {
            Label { title } icon: { Image(systemName: symbol).accessibilityHidden(true) }.labelStyle(ViewIconLabelStyle())
        } else {
            title
        }
    }
}

/// An icon on the words' baseline, at their size. A tall symbol reaches past the line instead of
/// making it taller, so buttons beside each other have one height.
struct ViewIconLabelStyle: LabelStyle {
    /// A count sits closer to its symbol than words do.
    var isCount = false

    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: isCount ? .center : .firstTextBaseline, spacing: isCount ? 3 : 6) {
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
                    if let title = element.panelTitle { Text(title).font(.headline).accessibilityAddTraits(.isHeader) }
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
        .environment(\.viewDrawsWhole, true)
        .presentationDetents([.medium, .large])
    }
}
