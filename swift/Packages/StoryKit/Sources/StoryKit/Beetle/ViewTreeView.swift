import Foundation
import Observation
import OverstoryWorkspace
import SwiftUI

/// What the app supplies to a drawn view: running its mutations, following its links, and
/// drawing what needs the tree the view came from.
public struct ViewTreeHost: Sendable {
    /// Run a mutation; a public error is thrown as `ViewActionError`.
    public var run: @MainActor @Sendable (ViewAction) async throws -> Void
    /// Follow a link, as the view's file wrote it.
    public var open: @MainActor @Sendable (String) -> Void
    /// Draw Markdown source, keeping to a number of lines when the view asks.
    public var markdown: @MainActor @Sendable (_ source: String, _ lines: Int?) -> AnyView
    /// Draw the image at `src`.
    public var image: @MainActor @Sendable (_ source: String, _ description: String?) -> AnyView
    /// Draw a person's portrait, from their profile TreeID.
    public var portrait: @MainActor @Sendable (String) -> AnyView
    public var personName: @MainActor @Sendable (String) -> String?
    /// The state of a view this device drew. Without one, controls bound to state can't change it.
    public var state: ViewState?

    public init(
        run: @escaping @MainActor @Sendable (ViewAction) async throws -> Void,
        open: @escaping @MainActor @Sendable (String) -> Void,
        markdown: @escaping @MainActor @Sendable (String, Int?) -> AnyView,
        image: @escaping @MainActor @Sendable (String, String?) -> AnyView,
        portrait: @escaping @MainActor @Sendable (String) -> AnyView,
        personName: @escaping @MainActor @Sendable (String) -> String?,
        state: ViewState? = nil
    ) {
        self.run = run
        self.open = open
        self.markdown = markdown
        self.image = image
        self.portrait = portrait
        self.personName = personName
        self.state = state
    }
}

/// A mutation's public error (Beetle, "Public errors"): what to tell the reader, and which
/// of the input's fields it is about.
public struct ViewActionError: LocalizedError, Equatable, Sendable {
    public var code: String
    public var message: String
    public var fields: [String: String]

    public init(code: String, message: String, fields: [String: String] = [:]) {
        self.code = code
        self.message = message
        self.fields = fields
    }

    public var errorDescription: String? { message }
}

/// One action a reader started: whether it is running, and how it failed.
@MainActor
@Observable
final class ViewActionRun {
    private(set) var isRunning = false
    var error: ViewActionError?

    /// Run `action`, then do what `then` says. True when the mutation succeeded.
    @discardableResult
    func start(_ action: ViewAction, then: JSONValue?, host: ViewTreeHost) async -> Bool {
        guard !isRunning else { return false }
        isRunning = true
        error = nil
        defer { isRunning = false }
        do {
            try await host.run(action)
            if let next = ViewAction(then) {
                try await host.run(next)
            } else if let change = ViewStateChange(then) {
                host.state?.set(change.key, to: change.value)
            } else if case let .string(link)? = then {
                host.open(link)
            }
            return true
        } catch let failure as ViewActionError {
            error = failure
        } catch is CancellationError {
        } catch {
            self.error = ViewActionError(code: "unavailable", message: error.localizedDescription)
        }
        return false
    }
}

/// A value the reader gave a control whose mutation stores it. It shows at once, and until the view
/// is drawn with it: a mutation answers before the change it made arrives.
@MainActor
@Observable
final class ViewPendingValue {
    /// What to show in place of the view's own value.
    private(set) var value: JSONValue?
    let run = ViewActionRun()
    /// How long to wait for the view after a success. A mutation need not store what it was given.
    @ObservationIgnored private let patience: Duration
    @ObservationIgnored private var choices = 0
    /// What the reader chose while the last choice was on its way, which goes after it.
    @ObservationIgnored private var next: (@MainActor (ViewActionRun) async -> Bool)?

    init(patience: Duration = .seconds(5)) { self.patience = patience }

    /// Shows `value` and runs `commit`, which says whether it succeeded. What is given while one
    /// runs shows at once too, and the last of it runs next.
    func give(_ value: JSONValue, commit: @escaping @MainActor (ViewActionRun) async -> Bool) async {
        choices += 1
        self.value = value
        guard !run.isRunning else { next = commit; return }
        next = commit
        while let commit = next {
            next = nil
            guard await commit(run) else { next = nil; self.value = nil; return }
        }
        let choice = choices
        guard self.value != nil else { return }
        let patience = patience
        Task { [weak self] in
            try? await Task.sleep(for: patience)
            if let self, self.choices == choice { self.value = nil }
        }
    }

    /// The view was drawn with another value. One that isn't the reader's may be older while the
    /// mutation runs, and is newer after it.
    func drawn(_ value: JSONValue?) {
        if value == self.value || !run.isRunning { self.value = nil }
    }

    /// The control now stands for something else.
    func forget() { value = nil }
}

private extension View {
    /// Lets go of what the reader chose once the view has it, or is about another row.
    func showing(_ pending: ViewPendingValue, until value: JSONValue?, of binding: ViewControlBinding) -> some View {
        onChange(of: value) { _, value in pending.drawn(value) }
            .onChange(of: binding.target) { pending.forget() }
    }
}

/// A form's controls' values, which are its action's input.
@MainActor
@Observable
final class ViewFormModel {
    var values: [String: JSONValue] = [:] {
        // A field's error goes once the reader changes the field, and the form's with any change.
        // A text field gives its text again when editing ends, which changes nothing.
        didSet {
            guard let error = run.error, !values.isEmpty, values != oldValue else { return }
            let left = error.fields.filter { values[$0.key] == oldValue[$0.key] }
            if left.count < error.fields.count || error.fields.isEmpty {
                run.error = left.isEmpty ? nil : ViewActionError(code: error.code, message: error.message, fields: left)
            }
        }
    }
    let run = ViewActionRun()
    @ObservationIgnored private(set) var action: ViewAction?
    @ObservationIgnored private var then: JSONValue?
    @ObservationIgnored private var initial: [String: JSONValue] = [:]
    /// The parameters the form's controls give.
    @ObservationIgnored private var names: Set<String> = []
    @ObservationIgnored private var host: ViewTreeHost?

    /// What to show for the whole form: an error about no field, or about one no control here
    /// gives. A control shows its own field's error.
    var errorText: String? {
        guard let error = run.error else { return nil }
        let elsewhere = error.fields.filter { !names.contains($0.key) }.sorted { $0.key < $1.key }
        if error.fields.isEmpty { return error.message }
        return elsewhere.isEmpty ? nil : elsewhere.map { "\($0.key): \($0.value)" }.joined(separator: "\n")
    }

    /// Take the form as last drawn. What the reader has typed stays.
    func update(_ element: ViewElement, host: ViewTreeHost) {
        action = ViewAction(element.props["action"])
        then = element.props["then"]
        self.host = host
        initial = [:]
        names = []
        gather(element)
    }

    private func gather(_ element: ViewElement) {
        for child in element.elements {
            if let name = child.string("name"), ViewTreeView.controls.contains(child.type) || child.flag("editable") {
                names.insert(name)
                initial[name] = child.props["initial"].map(ViewValue.input) ?? (child.type == "Toggle" ? .bool(false) : nil)
            }
            if child.type != "Form" { gather(child) }
        }
    }

    func value(_ name: String) -> JSONValue? { values[name] ?? initial[name] }

    /// The input the form would send: what its action gives, and each control's value. A
    /// control nobody has filled gives nothing, so its parameter is absent.
    var input: [String: JSONValue] { initial.merging(values) { _, typed in typed } }

    func submit() async {
        guard let action, let host else { return }
        if await run.start(action.giving(input), then: then, host: host) { values = [:] }
    }
}

/// Draws a view tree natively (Apps 011), whether the host evaluated it or this device did. Only
/// this device's drawings have state a control can change.
public struct ViewTreeView: View {
    static let controls: Set<String> = ["TextField", "Toggle", "Picker"]

    let tree: [ViewTreeItem]
    let host: ViewTreeHost
    let titleFont: Font?
    @State private var held = ViewHeldHost()

    /// With a `titleFont` the view is a page of its own, and its first heading the page's title.
    public init(tree: [ViewTreeItem], host: ViewTreeHost, titleFont: Font? = nil) {
        self.tree = titleFont == nil ? tree : tree.titled
        self.host = host
        self.titleFont = titleFont
    }

    public var body: some View {
        ViewColumnLayout(spacing: ViewLayoutFacts.Step.medium.points, fills: true) {
            ViewItems(items: tree, context: ViewContext(host: held.host(as: host)), container: .root)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.viewTitleFont, titleFont)
    }
}

extension EnvironmentValues {
    @Entry fileprivate var viewTitleFont: Font?
    /// Whether a long list is drawn at once, as where its height decides its container's.
    @Entry var viewDrawsWhole = false
}

/// One host for as long as a view is shown, whose functions are always the app's latest. The app
/// makes its host anew each time it draws, and to SwiftUI new functions are a change to every
/// element: one like would draw every card again.
@MainActor
final class ViewHeldHost {
    /// Apart from the host, whose functions keep it: an action can outlive the view.
    @MainActor private final class Latest {
        var host: ViewTreeHost
        init(_ host: ViewTreeHost) { self.host = host }
    }
    private var latest: Latest?
    private var held: ViewTreeHost?

    func host(as host: ViewTreeHost) -> ViewTreeHost {
        if let latest, let held, held.state === host.state {
            latest.host = host
            return held
        }
        let latest = Latest(host)
        let next = ViewTreeHost(
            run: { try await latest.host.run($0) },
            open: { latest.host.open($0) },
            markdown: { latest.host.markdown($0, $1) },
            image: { latest.host.image($0, $1) },
            portrait: { latest.host.portrait($0) },
            personName: { latest.host.personName($0) },
            state: host.state)
        self.latest = latest
        held = next
        return next
    }
}

@MainActor
struct ViewContext {
    var host: ViewTreeHost
    var form: ViewFormModel?
    /// Where forms keep what was typed while they aren't drawn: a menu's, for its closed panel.
    var drafts: ViewFormDrafts?
}

enum ViewContainer { case root, column, row }

/// An element's children, each told how its container places it.
struct ViewItems: View {
    let items: [ViewTreeItem]
    let context: ViewContext
    let container: ViewContainer

    private struct Identified: Identifiable {
        var id: String
        var item: ViewTreeItem
    }

    /// Siblings are told apart by their keys, so a row keeps its controls when rows around it
    /// come and go, and otherwise by their places.
    private var identified: [Identified] {
        var seen: [String: Int] = [:]
        return items.enumerated().map { index, item in
            let own = if case let .element(element) = item, let key = element.key { "\(element.type) \(key)" } else { "# \(index)" }
            let repeats = seen[own, default: 0]
            seen[own] = repeats + 1
            return Identified(id: repeats == 0 ? own : "\(own) \(repeats)", item: item)
        }
    }

    var body: some View {
        ViewGradually(items: identified, state: context.host.state) { child in
            switch child.item {
            case let .text(text):
                Text(text).layoutValue(key: ViewFlowItem.self, value: ViewFlowItem(placement: container == .row ? .center : .start))
            case let .element(element):
                ViewElementView(element: element, context: context, container: container)
            }
        }
    }
}

/// How many of a long list's items a frame draws: what is already drawn, and a batch more.
struct ViewBatches: Hashable {
    /// More than a window shows of cards, which are what takes longest to draw.
    static let first = 16
    static let next = 12

    /// What the last frame drew, by identity.
    private(set) var drawn: Set<String> = []

    init() {}

    /// Goes on from what was drawn of `ids` before the list was last let go of.
    init(of ids: [String], after drawn: Set<String>) {
        if ids.count > Self.first, !drawn.isEmpty { self.drawn = drawn.intersection(ids) }
    }

    /// How many of `ids`, from the top, to draw now.
    func count(of ids: [String]) -> Int {
        guard ids.count > Self.first else { return ids.count }
        var new = drawn.isEmpty ? Self.first : Self.next
        return ids.firstIndex { id in
            if drawn.contains(id) { return false }
            new -= 1
            return new < 0
        } ?? ids.count
    }

    /// The next frame keeps what this one drew. What has gone is forgotten, as it is drawn anew
    /// if it comes back.
    mutating func advance(past ids: [String]) { drawn = ids.count > Self.first ? Set(ids.prefix(count(of: ids))) : [] }
}

/// What a long list's next batch waits for.
private struct Waiting: Hashable {
    var next: ViewBatches
    var isNear: Bool
}

/// A list's items. A long one's are drawn a batch a frame, and only as far as a window past what
/// the reader has scrolled to, so the first of them show at once and the rest cost nothing.
private struct ViewGradually<Item: Identifiable, Content: View>: View where Item.ID == String {
    let items: [Item]
    /// Remembers what was drawn when the view is let go of and made again.
    let state: ViewState?
    @ViewBuilder let content: (Item) -> Content
    @State private var latest: ViewBatches?
    /// Whether what is drawn ends within a window of what the reader sees.
    @State private var isNear = false
    @Environment(\.viewDrawsWhole) private var drawsWhole

    var body: some View {
        let ids = drawsWhole ? [] : items.map(\.id)
        let batches = latest ?? ViewBatches(of: ids, after: state?.drawnItems ?? [])
        let count = drawsWhole ? items.count : batches.count(of: ids)
        ForEach(items.prefix(count)) { content($0) }
        // Only a list with something left to draw, or to remember, has this last item.
        let next = { var next = batches; next.advance(past: ids); return next }()
        if next != batches {
            Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
                .onGeometryChange(for: Bool.self) { end in
                    guard let window = end.bounds(of: .scrollView(axis: .vertical)) else { return true }
                    return window.maxY + window.height > 0
                } action: { isNear = $0 }
                .task(id: Waiting(next: next, isNear: isNear)) {
                    // A frame for what is drawn to show, and for the reader's scrolling.
                    try? await Task.sleep(for: .milliseconds(16))
                    // What has gone is forgotten wherever the reader is.
                    if !Task.isCancelled, isNear || next.drawn.isSubset(of: batches.drawn) {
                        latest = next
                        state?.remember(next.drawn)
                    }
                }
                // Outermost, where the container reads it.
                .layoutValue(key: ViewFlowItem.self, value: ViewFlowItem(rest: items.count - count))
        }
    }
}

private struct ViewElementView: View {
    let element: ViewElement
    let context: ViewContext
    let container: ViewContainer
    /// An `em` of the reader's body text.
    @ScaledMetric(relativeTo: .body) private var em: CGFloat = 16

    var body: some View {
        let facts = ViewLayoutFacts(element, inRow: container == .row)
        // A view's own element has the whole width, so that its children can be placed across it.
        // So has one whose width is fixed, which its content may not fill.
        let isFixed = facts.minWidth != nil && facts.minWidth == facts.maxWidth
        let fillsWidth = container == .root || isFixed || (container == .row ? facts.grow > 0 : facts.placement == .stretch)
        let fillsHeight = container == .row ? facts.placement == .stretch : facts.grow > 0
        content(facts, fillsWidth: fillsWidth)
            .viewFilling(width: fillsWidth, height: fillsHeight)
            .viewPadding(facts.padding.points)
            .viewRole(facts.role == .tag && element.drawsOwnTag ? nil : facts.role, isPageTitle: element.isPageTitle)
            .viewWidth(minimum: facts.minWidth.map { $0 * em }, maximum: facts.maxWidth.map { $0 * em })
            .layoutValue(key: ViewFlowItem.self, value: ViewFlowItem(grow: facts.grow, placement: container == .root ? .start : facts.placement,
                                                                     isHeaded: element.isHeaded))
    }

    @ViewBuilder
    private func content(_ facts: ViewLayoutFacts, fillsWidth: Bool) -> some View {
        switch element.type {
        case "Text":
            if element.flag("editable") {
                ViewTextControl(element: element, context: context, isPlain: true, wraps: element.isPageTitle)
            } else {
                Text(element.text)
            }
        case "Markdown":
            context.host.markdown(element.string("source") ?? "", element.lineCount)
        case "Link":
            let link = Button {
                if let to = element.string("to") { context.host.open(to) }
            } label: {
                ViewIconLabel(symbol: element.symbol) { children(facts, fills: fillsWidth) }
            }
            .foregroundStyle(.tint)
            .accessibilityAddTraits(.isLink)
            .disabled(element.string("to") == nil)
            if facts.role == .tag {
                link.viewTagButton()
            } else {
                link.buttonStyle(.plain)
            }
        case "Image":
            if let person = ViewValue.person(element.props["person"]) {
                context.host.portrait(person)
            } else if let source = element.string("src") {
                context.host.image(source, element.string("alt"))
            }
        case "Button":
            ViewButton(element: element, context: context)
        case "Menu":
            ViewMenu(element: element, context: context)
        case "TextField":
            ViewTextControl(element: element, context: context, isPlain: false)
        case "Toggle":
            ViewToggle(element: element, context: context)
        case "Picker":
            ViewPicker(element: element, context: context)
        case "Form":
            ViewForm(element: element, context: context, spacing: facts.spacing.points, fills: fillsWidth)
        case "Row":
            ViewRowLayout(spacing: facts.spacing.points, fills: fillsWidth) {
                ViewItems(items: element.children, context: context, container: .row)
            }
        case "List", "Rows":
            ViewRowsView(rows: ViewRows(element), context: context, spacing: facts.spacing.points)
        case "Bullet" where element.props["action"] != nil:
            ViewPicker(element: element, context: context)
        case "Bullet":
            ViewBullet(element: element, context: context)
        case "People":
            HStack(spacing: -4) {
                ForEach(ViewValue.people(element.props["value"]), id: \.self) { person in
                    context.host.portrait(person).accessibilityLabel(context.host.personName(person) ?? "Person")
                }
            }
            .viewLevelWithWords(em: em)
        case "Count":
            Text(ViewValue.count(element.props["of"]).formatted()).foregroundStyle(.secondary).monospacedDigit()
        case "Date":
            if let value = ViewValue.date(element.props["value"]) {
                Text(value.date, format: value.isDay ? .dateTime.day().month().year() : .dateTime.day().month().year().hour().minute())
            }
        case "#group":
            VStack(alignment: .leading, spacing: facts.spacing.points) {
                ViewGroupHeading(value: element.props["value"] ?? .null, context: context)
                children(facts, fills: false)
            }
        default:
            // `Section`, `Card`, `Column`, and a type this version doesn't know, whose children still read.
            children(facts, fills: fillsWidth)
        }
    }

    private func children(_ facts: ViewLayoutFacts, fills: Bool) -> some View {
        ViewColumnLayout(spacing: facts.spacing.points, fills: fills) {
            ViewItems(items: element.children, context: context, container: .column)
        }
    }
}

/// What most elements don't have, added only to those that do: each costs every card of a long
/// list, whether or not it changes anything.
private extension View {
    @ViewBuilder func viewFilling(width: Bool, height: Bool) -> some View {
        if width || height {
            frame(maxWidth: width ? .infinity : nil, maxHeight: height ? .infinity : nil, alignment: .topLeading)
        } else {
            self
        }
    }

    @ViewBuilder func viewPadding(_ points: CGFloat) -> some View {
        if points > 0 { padding(points) } else { self }
    }

    @ViewBuilder func viewRole(_ role: ViewLayoutFacts.Role?, isPageTitle: Bool) -> some View {
        if let role { modifier(ViewRoleModifier(role: role, isPageTitle: isPageTitle)) } else { self }
    }

    @ViewBuilder func viewWidth(minimum: CGFloat?, maximum: CGFloat?) -> some View {
        if minimum == nil, maximum == nil {
            self
        } else {
            ViewWidthBounds(minimum: minimum, maximum: maximum) { self }
        }
    }
}

/// How this client draws the roles a `style` names.
private struct ViewRoleModifier: ViewModifier {
    var role: ViewLayoutFacts.Role
    var isPageTitle = false
    @Environment(\.viewTitleFont) private var titleFont
    @Environment(\.viewIsInList) private var isInList

    func body(content: Content) -> some View {
        switch role {
        case .heading:
            content.font((isPageTitle ? titleFont : nil) ?? (isInList ? .headline : .title3.weight(.semibold))).accessibilityAddTraits(.isHeader)
        case .secondary:
            content.foregroundStyle(.secondary)
        case .card:
            content
                .padding(16)
                .background(ViewGray.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        case .tag:
            content.modifier(ViewTagShape())
        }
    }
}

/// The grays of a page's code, so what a view draws on a page matches it: Quagmire's
/// `EditorTheme.codeBackground`, whole behind inline code and halved behind a code block.
private enum ViewGray {
    static let tag = Color(ViewGray.codeBackground)
    static let card = tag.opacity(0.5)

    #if os(macOS)
    private static let codeBackground = NSColor(name: nil) {
        $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? NSColor(white: 1, alpha: 0.08) : NSColor(srgbRed: 135 / 255, green: 131 / 255, blue: 120 / 255, alpha: 0.15)
    }
    #else
    private static let codeBackground = UIColor {
        $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.08) : UIColor(red: 135 / 255, green: 131 / 255, blue: 120 / 255, alpha: 0.15)
    }
    #endif
}

/// A little smaller than the text around it: 13 points on the Mac and on iPhone.
private enum ViewSmallText {
    #if os(macOS)
    static let font = Font.body
    #else
    static let font = Font.footnote
    #endif
}

/// The look of a tag.
private struct ViewTagShape: ViewModifier {
    var isLit = false

    func body(content: Content) -> some View {
        content
            .font(ViewSmallText.font)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(ViewGray.tag, in: Capsule())
            .background(ViewGray.tag.opacity(isLit ? 1 : 0), in: Capsule())
    }
}

/// A tag that is a link or a picker: all of it takes the click, and it darkens under the pointer.
private struct ViewTagButtonStyle: ButtonStyle {
    @State private var isHovered = false
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .modifier(ViewTagShape(isLit: isEnabled && (isHovered || configuration.isPressed)))
            .onHover { isHovered = $0 }
            .padding(.vertical, ViewQuietButtonStyle.reach)
            .contentShape(.rect)
    }
}

private extension View {
    /// Draws a button or menu as a tag, taking only the tag's room in a row.
    func viewTagButton() -> some View {
        buttonStyle(ViewTagButtonStyle()).padding(.vertical, -ViewQuietButtonStyle.reach)
    }
}

// MARK: - Actions and controls

struct ViewErrorText: View {
    let message: String

    var body: some View {
        Label(message, systemImage: "exclamationmark.triangle")
            .font(.callout)
            .foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// The forms of a menu's panel, which outlive its closing. Each is known by what it does, so a
/// page that turns to another row starts a new one.
@MainActor
final class ViewFormDrafts {
    private var forms: [(action: ViewAction?, form: ViewFormModel)] = []

    func form(_ element: ViewElement) -> ViewFormModel {
        var action = ViewAction(element.props["action"])
        action?.version = nil
        if let known = forms.first(where: { $0.action == action }) { return known.form }
        let form = ViewFormModel()
        forms.append((action, form))
        return form
    }
}

/// What pressing a `Button` does, wherever it is drawn: its action, or, in a form with none of
/// its own, sending the form.
@MainActor
struct ViewPress {
    let context: ViewContext
    let submits: Bool
    private let action: ViewAction?
    private let change: ViewStateChange?
    private let then: JSONValue?

    init(_ element: ViewElement, _ context: ViewContext) {
        self.context = context
        submits = element.props["action"] == nil && context.form != nil
        action = ViewAction(element.props["action"])
        change = context.host.state == nil ? nil : ViewStateChange(element.props["action"])
        then = element.props["then"]
    }

    var isEnabled: Bool { submits || action != nil || change != nil }

    func run(_ run: ViewActionRun) async {
        if let change {
            context.host.state?.set(change.key, to: change.value)
            if case let .string(link)? = then { context.host.open(link) }
        } else if submits {
            await context.form?.submit()
        } else if let action {
            await run.start(action, then: then, host: context.host)
        }
    }
}

private struct ViewButton: View {
    let element: ViewElement
    let context: ViewContext
    @State private var run = ViewActionRun()

    var body: some View {
        let press = ViewPress(element, context)
        let isRunning = press.submits ? context.form?.run.isRunning == true : run.isRunning
        VStack(alignment: .leading, spacing: 4) {
            Button {
                Task { await press.run(run) }
            } label: {
                ViewIconLabel(symbol: element.symbol) {
                    HStack(spacing: 6) { ViewItems(items: element.children, context: context, container: .row) }
                }
                    .opacity(isRunning ? 0.4 : 1)
                    .overlay { if isRunning { ProgressView().controlSize(.small) } }
            }
            .buttonStyle(.bordered)
            .disabled(isRunning || !press.isEnabled)
            if let error = run.error { ViewErrorText(message: error.message) }
        }
    }
}

private struct ViewForm: View {
    let element: ViewElement
    let context: ViewContext
    let spacing: CGFloat
    let fills: Bool
    @State private var own = ViewFormModel()

    var body: some View {
        let model = context.drafts?.form(element) ?? own
        let context = ViewContext(host: context.host, form: model)
        ViewColumnLayout(spacing: spacing, fills: fills) {
            ViewItems(items: element.children, context: context, container: .column)
            if let message = model.errorText { ViewErrorText(message: message) }
        }
        .disabled(model.run.isRunning)
        .onChange(of: element, initial: true) { model.update(element, host: context.host) }
    }
}

/// What a control shows and where a change goes: a form's parameter, a mutation the control
/// runs on each change, or the view's state.
@MainActor
private struct ViewControlBinding {
    let element: ViewElement
    let context: ViewContext

    var formName: String? { context.form == nil ? nil : element.string("name") }

    /// The control's own action and the parameter a change fills.
    var action: (call: ViewAction, parameter: String)? {
        guard formName == nil, let call = ViewAction(element.props["action"]),
              case let .object(fields)? = element.props["action"], case let .string(parameter)? = fields["fills"] else { return nil }
        return (call, parameter)
    }

    /// What the control changes, whichever version of its code the view was drawn from.
    var target: ViewAction? {
        var call = action?.call
        call?.version = nil
        return call
    }

    /// The state the control is bound to, which changes at once.
    var state: (values: ViewState, key: BeetleStateKey)? {
        guard formName == nil, element.props["action"] == nil, let values = context.host.state, let key = BeetleStateKey(element.props["state"]) else { return nil }
        return (values, key)
    }

    var isEditable: Bool { formName != nil || action != nil || state != nil }

    var value: JSONValue? {
        if let formName { return context.form?.value(formName) }
        // What the reader chose, before the view is drawn with it.
        if let state, let chosen = state.values.values[state.key] { return ViewValue.input(chosen) }
        return element.props["value"].map(ViewValue.input)
    }

    /// Give the new value where nothing has to run for it. False when a mutation does.
    func setAtOnce(_ value: JSONValue) -> Bool {
        if let formName { context.form?.values[formName] = ViewValue.input(value); return true }
        if let state { state.values.set(state.key, to: value); return true }
        return false
    }

    func error(_ run: ViewActionRun) -> String? {
        if let formName { return context.form?.run.error?.fields[formName] }
        return run.error?.message
    }

    /// Run the control's mutation with the new value. True when it succeeded.
    func commit(_ value: JSONValue, run: ViewActionRun) async -> Bool {
        guard let action else { return false }
        return await run.start(action.call.giving([action.parameter: value]), then: element.props["then"], host: context.host)
    }
}

private struct ViewTextControl: View {
    let element: ViewElement
    let context: ViewContext
    /// An editable `Text` reads as text until it is edited.
    let isPlain: Bool
    /// The page's title is as long as it needs to be.
    var wraps = false
    @State private var pending = ViewPendingValue()
    @State private var draft: String?
    /// What state held when the reader started typing, which Escape puts back.
    @State private var before: String?
    @FocusState private var isFocused: Bool

    private var binding: ViewControlBinding { ViewControlBinding(element: element, context: context) }

    var body: some View {
        let binding = binding
        let shown = ViewValue.text(binding.value)
        VStack(alignment: .leading, spacing: 4) {
            if binding.isEditable {
                field(shown: shown)
                    .focused($isFocused)
                    .onSubmit { submit(shown) }
                    .onChange(of: isFocused) { _, focused in
                        if binding.state != nil { before = focused ? shown : nil }
                        if !focused { commit(shown) }
                    }
                    .showing(pending, until: .string(shown), of: binding)
                    #if os(macOS)
                    .onExitCommand {
                        if let before { _ = binding.setAtOnce(.string(before)) }
                        draft = nil
                        isFocused = false
                    }
                    #endif
            } else if isPlain {
                Text(shown)
            } else {
                field(shown: shown).disabled(true)
            }
            if let error = binding.error(pending.run) { ViewErrorText(message: error) }
        }
    }

    @ViewBuilder
    private func field(shown: String) -> some View {
        let text = Binding(
            get: { draft ?? pendingText ?? shown },
            set: { typed in
                // A field of several lines takes Return as text.
                let line = wraps ? typed.filter { !$0.isNewline } : typed
                if !binding.setAtOnce(.string(line)) { draft = line }
                if line != typed { submit(shown) }
            })
        if isPlain {
            TextField(element.string("placeholder") ?? "", text: text, axis: wraps ? .vertical : .horizontal).textFieldStyle(.plain)
        } else {
            TextField(element.string("placeholder") ?? "", text: text).textFieldStyle(.roundedBorder)
                // Beside other things in a row it has a width of its own, whatever is typed.
                .frame(minWidth: 100, idealWidth: 220, maxWidth: .infinity)
        }
    }

    private var pendingText: String? { if case let .string(text)? = pending.value { text } else { nil } }

    private func submit(_ shown: String) {
        if binding.formName != nil {
            Task { await context.form?.submit() }
        } else {
            commit(shown)
        }
    }

    /// The new text goes back to the field's on an error. What is typed while it is stored stays,
    /// and is stored after it unless the reader is still typing.
    private func commit(_ shown: String) {
        guard let typed = draft, !pending.run.isRunning else { return }
        draft = nil
        guard typed != pendingText ?? shown else { return }
        let binding = binding
        Task {
            await pending.give(.string(typed)) { await binding.commit(.string(typed), run: $0) }
            if !isFocused { commit(typed) }
        }
    }
}

private struct ViewToggle: View {
    let element: ViewElement
    let context: ViewContext
    @State private var pending = ViewPendingValue()

    var body: some View {
        let binding = ViewControlBinding(element: element, context: context)
        let stored = JSONValue.bool(binding.value == .bool(true))
        let isOn = pending.value ?? stored == .bool(true)
        VStack(alignment: .leading, spacing: 4) {
            Toggle(isOn: Binding(get: { isOn }, set: { value in
                if binding.setAtOnce(.bool(value)) { return }
                Task { await pending.give(.bool(value)) { await binding.commit(.bool(value), run: $0) } }
            })) {
                let words = ViewItems(items: element.children, context: context, container: .row)
                if let symbol = element.symbol {
                    ViewLitLabel(symbol: symbol, isOn: isOn, count: element.count) { HStack(spacing: 6) { words } }
                        .accessibilityLabel(element.spokenWithSymbol)
                } else {
                    words
                }
            }
                .modifier(ViewToggleShape(isButton: element.string("icon") != nil))
                .disabled(!binding.isEditable)
                .showing(pending, until: stored, of: binding)
            if let error = binding.error(pending.run) { ViewErrorText(message: error) }
        }
    }
}

/// A toggle with an icon is a button whose symbol is filled while it is on (Beetle, "Icons"), with
/// no border, as the heart in Photos.
private struct ViewToggleShape: ViewModifier {
    let isButton: Bool

    func body(content: Content) -> some View {
        if isButton {
            content.toggleStyle(.button).viewQuietButton().padding(.trailing, ViewQuietButtonStyle.roomAfterCount)
        } else {
            content
        }
    }
}

/// A button with no border: a `Toggle` or a `Menu` with an icon, and a `Picker` that reads as its value.
struct ViewQuietButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    /// With no border, a count needs more room from what follows than a row leaves.
    static let roomAfterCount: CGFloat = 6

    /// What a finger needs beyond a line of text, above and below it. A system menu opens only from
    /// inside its label's own size, so the label takes this and `viewQuietButton` gives it back.
    #if os(iOS)
    static let reach: CGFloat = 12
    private static let target: CGFloat = 44
    #else
    static let reach: CGFloat = 0
    private static let target: CGFloat = 24
    #endif

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed || !isEnabled ? 0.5 : 1)
            .padding(.vertical, Self.reach)
            .background { Color.clear.frame(minWidth: Self.target, minHeight: Self.target).contentShape(Rectangle()) }
            .contentShape(Rectangle())
    }
}

extension View {
    /// Draws a button, toggle or menu with no border, taking only its words' room in a row.
    func viewQuietButton() -> some View {
        buttonStyle(ViewQuietButtonStyle()).padding(.vertical, -ViewQuietButtonStyle.reach)
    }
}

/// The label of a quiet button with an icon, which is filled in the accent color while it is on.
struct ViewLitLabel<Title: View>: View {
    let symbol: String
    let isOn: Bool
    /// The number its words are, when they are only that.
    let count: Int?
    @ViewBuilder let title: Title
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false
    /// As wide as the widest usual symbol, so the words of one under another start together.
    @ScaledMetric(relativeTo: .body) private var iconWidth: CGFloat = 20

    var body: some View {
        let quiet = ViewQuiet.style(isHovered: isHovered && isEnabled)
        Label {
            if let count {
                // A zero says nothing, but keeps its room for the one that follows it.
                title.font(ViewSmallText.font).monospacedDigit().foregroundStyle(isOn ? AnyShapeStyle(.tint) : quiet).opacity(count == 0 ? 0 : 1)
            } else {
                title.foregroundStyle(quiet)
            }
        } icon: {
            // Both are measured, so nothing beside it moves when one takes the other's place.
            ZStack {
                Image(systemName: symbol).symbolVariant(.fill).opacity(isOn ? 1 : 0).foregroundStyle(.tint)
                Image(systemName: symbol).opacity(isOn ? 0 : 1).foregroundStyle(quiet)
            }
            .frame(minWidth: iconWidth)
            .accessibilityHidden(true)
        }
        .labelStyle(ViewIconLabelStyle(isCount: count != nil))
        .onHover { isHovered = $0 }
    }
}

/// Quieter than the text around it, until the pointer is over it.
enum ViewQuiet {
    static func style(isHovered: Bool) -> AnyShapeStyle { AnyShapeStyle(isHovered ? .primary : .secondary) }
}

/// The label of a button that is quiet whatever its state.
struct ViewQuietLabel<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    var body: some View {
        content.foregroundStyle(ViewQuiet.style(isHovered: isHovered && isEnabled)).onHover { isHovered = $0 }
    }
}

private struct ViewPicker: View {
    let element: ViewElement
    let context: ViewContext
    /// A list's bullet, whose dot says its value.
    var isDot = false
    @State private var pending = ViewPendingValue()

    private struct Option: Identifiable {
        var id: Int
        var value: JSONValue
        var label: String
        var color: Color?
    }

    var body: some View {
        let binding = ViewControlBinding(element: element, context: context)
        let given: [JSONValue] = if case let .array(options)? = element.props["options"] { options } else { [] }
        let options = given.enumerated().map { index, option in
            Option(id: index, value: ViewValue.input(option), label: ViewValue.text(option, people: context.host.personName),
                   color: Color(viewHex: ViewValue.color(option)))
        }
        let shown = pending.value ?? binding.value
        let choice = options.first { $0.value == shown }
        // A value that isn't an option still shows, and nothing chosen says so.
        let other = ViewValue.text(element.props["value"] ?? shown, people: context.host.personName)
        let name = choice?.label ?? (other.isEmpty ? "Choose…" : other)
        VStack(alignment: .leading, spacing: 4) {
            let picker = Picker(selection: Binding(get: { options.first { $0.value == shown }?.id ?? -1 }, set: { id in
                guard let option = options.first(where: { $0.id == id }) else { return }
                // State keeps the option as it is, a row or an enum's value among them.
                if binding.setAtOnce(given[id]) { return }
                Task { await pending.give(option.value) { await binding.commit(option.value, run: $0) } }
            })) {
                if choice == nil { Text(name).tag(-1) }
                ForEach(options) { option in
                    if let color = option.color {
                        Label { Text(option.label) } icon: { ViewDot.menuImage(color) }.tag(option.id)
                    } else {
                        Text(option.label).tag(option.id)
                    }
                }
            } label: {
                ViewItems(items: element.children, context: context, container: .row)
            }
            if element.readsAsValue {
                let isTag = element.string("style") == "tag"
                let value = ViewDotted(color: choice == nil ? Color(viewHex: ViewValue.color(element.props["value"])) : choice?.color, text: name)
                let mark = ViewListDot(color: choice?.color ?? Color(viewHex: ViewValue.color(element.props["value"])))
                if binding.isEditable {
                    let menu = Menu {
                        picker.pickerStyle(.inline).labelsHidden()
                    } label: {
                        HStack(spacing: 5) {
                            if isDot {
                                mark
                            } else {
                                value
                                Image(systemName: "chevron.down").imageScale(.small).font(.caption2.weight(.semibold))
                                    .foregroundStyle(.secondary).accessibilityHidden(true)
                            }
                        }
                        .transaction(value: name) { $0.animation = nil }
                    }
                    .menuStyle(.button)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel(name)
                    if isDot { menu.buttonStyle(.plain).help(name) } else if isTag { menu.viewTagButton() } else { menu.viewQuietButton() }
                } else if isDot {
                    mark.help(name).accessibilityLabel(name)
                } else if isTag {
                    value.modifier(ViewTagShape())
                } else {
                    value
                }
            } else {
                picker.fixedSize().disabled(!binding.isEditable)
            }
            if let error = binding.error(pending.run) { ViewErrorText(message: error) }
        }
        .showing(pending, until: binding.value, of: binding)
    }
}

// MARK: - Lists and values

private struct ViewGroupHeading: View {
    let value: JSONValue
    let context: ViewContext

    var body: some View {
        let text = ViewValue.text(value, people: context.host.personName)
        Text(text.isEmpty ? "None" : text).font(.headline).accessibilityAddTraits(.isHeader)
    }
}

private struct ViewRowsView: View {
    let rows: ViewRows
    let context: ViewContext
    let spacing: CGFloat
    @ScaledMetric(relativeTo: .body) private var em: CGFloat = 16

    @State private var run = ViewActionRun()
    /// Tells this list's lines from another's when one is dropped.
    @State private var list = UUID().uuidString
    /// The section a line is held over.
    @State private var target: Int?

    /// The sections `line` can move to, and what each is called.
    private func moves(_ line: ViewElement, from index: Int) -> [(id: Int, title: String, action: ViewAction)] {
        rows.groups.indices.compactMap { other in
            guard let action = rows.move(line, from: index, to: other) else { return nil }
            let heading = rows.groups[other].heading.compactMap { item in if case let .element(element) = item { element.text } else { nil } }.joined(separator: " ")
            let title = heading.isEmpty ? ViewValue.text(rows.groups[other].takes[action.name], people: context.host.personName) : heading
            return (other, title.isEmpty ? "None" : title, action)
        }
    }

    private func move(_ action: ViewAction) { Task { await run.start(action, then: nil, host: context.host) } }

    /// Moves the line that `dropped` says, as its drag wrote it, to the section at `index`.
    private func take(_ dropped: [String], at index: Int) -> Bool {
        let parts = dropped.first?.split(separator: "\n", maxSplits: 2).map(String.init) ?? []
        guard parts.count == 3, parts[0] == list, let from = Int(parts[1]), rows.groups.indices.contains(from),
              let line = rows.groups[from].lines.first(where: { $0.key == parts[2] }), let action = rows.move(line, from: from, to: index) else { return false }
        move(action)
        return true
    }

    @ViewBuilder private func movable(_ line: ViewElement, from index: Int, _ content: some View) -> some View {
        if let key = line.key, line.props["move"] != nil {
            content.contentShape(.rect).draggable("\(list)\n\(index)\n\(key)").contextMenu {
                let moves = moves(line, from: index)
                if !moves.isEmpty {
                    Menu("Move to") { ForEach(moves, id: \.id) { move in Button(move.title) { self.move(move.action) } } }
                }
            }
        } else { content }
    }

    @ViewBuilder private func taking(_ index: Int, _ content: some View) -> some View {
        if rows.groups[index].takes.isEmpty { content } else {
            content
                .background(Color.accentColor.opacity(target == index ? 0.1 : 0), in: RoundedRectangle(cornerRadius: 6))
                .dropDestination(for: String.self) { dropped, _ in take(dropped, at: index) } isTargeted: { isOver in
                    if isOver { target = index } else if target == index { target = nil }
                }
        }
    }

    /// A group's heading and its lines.
    @ViewBuilder private func section(_ group: ViewRows.Group, at index: Int) -> some View {
        if let value = group.value {
            ViewGroupHeading(value: value, context: context).padding(.top, index == 0 ? 0 : 12)
        }
        if !group.heading.isEmpty {
            ViewColumnLayout(spacing: spacing, fills: true) { ViewItems(items: group.heading, context: context, container: .column) }
                .environment(\.viewIsInList, true)
                .padding(.top, index > 0 && group.isHeaded ? 12 : 0)
        }
        ViewColumnLayout(spacing: rows.isNative ? 0 : spacing, fills: true) {
            ViewGradually(items: group.lines.enumerated().map { Line(id: $1.key ?? "# \($0)", element: $1) }, state: context.host.state) { line in
                movable(line.element, from: index, cells(line.element))
            }
        }
    }

    @ViewBuilder private func cells(_ line: ViewElement) -> some View {
        if rows.isNative {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: ViewListDot.gap) {
                    ForEach(Array(line.children.enumerated()), id: \.offset) { _, cell in
                        switch cell {
                        case let .element(text) where text.type == "Markdown":
                            EmptyView()
                        case let .element(bullet) where bullet.type == "Bullet":
                            ViewPicker(element: bullet, context: context, isDot: true)
                        case let .element(link) where link.type == "Link":
                            ViewListLink(element: link, context: context)
                        case let .element(portrait) where portrait.type == "Image":
                            ViewItems(items: [cell], context: context, container: .row).viewLevelWithWords(em: em)
                        default:
                            ViewItems(items: [cell], context: context, container: .row)
                        }
                    }
                    Spacer(minLength: 0)
                }
                // No taller than the words, so that every line's are as far below its divider.
                .environment(\.viewPortraitSize, ViewListDot.portrait)
                ViewListText(line: line, context: context)
                Divider()
                    .padding(.leading, ViewListDot.inset(line))
                    .padding(.top, 8)
            }
            .padding(.top, 8)
        } else {
            ViewRowLayout(spacing: line.type == "Row" ? ViewLayoutFacts(line, inRow: false).spacing.points : spacing, fills: true) {
                ViewItems(items: line.children, context: context, container: .row)
            }
        }
    }

    private struct Line: Identifiable {
        /// Its row's key, so that what a control shows, such as an error, stays with its row in a search.
        var id: String
        var element: ViewElement
    }

    var body: some View {
        VStack(alignment: .leading, spacing: rows.isNative ? 0 : spacing) {
            ForEach(Array(rows.groups.enumerated()), id: \.offset) { index, group in
                taking(index, VStack(alignment: .leading, spacing: rows.isNative ? 0 : spacing) { section(group, at: index) })
            }
            if let error = run.error { ViewErrorText(message: error.message).padding(.top, 8) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private extension View {
    /// Level with the middle of the words beside it. A photo has no baseline, and initials have their own.
    func viewLevelWithWords(em: CGFloat) -> some View {
        alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + em * 0.35 }
    }
}

extension EnvironmentValues {
    /// Whether a heading is a list's, which is smaller than a page's.
    @Entry fileprivate var viewIsInList = false
    /// How large a host draws the portraits of a `People`.
    @Entry public var viewPortraitSize: CGFloat = 24
}

/// The start of a list line's Markdown, below its other cells and in line with the words after its dot or portrait.
private struct ViewListText: View {
    /// As wide as a page's text.
    static let widest: CGFloat = 708
    let line: ViewElement
    let context: ViewContext

    var body: some View {
        ForEach(Array(line.elements.filter { $0.type == "Markdown" }.enumerated()), id: \.offset) { _, cell in
            let lines = cell.lineCount
            // Each written line takes a line or more, so no more of them than that are read.
            let written = (cell.string("source") ?? "").split(whereSeparator: \.isNewline).lazy
                .filter { $0.contains { !$0.isWhitespace } }.prefix(lines ?? .max)
            if !written.isEmpty {
                context.host.markdown(written.joined(separator: "\n"), lines)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: Self.widest, alignment: .leading)
                    .padding(.leading, ViewListDot.inset(line))
                    .padding(.top, 2)
            }
        }
    }
}

/// A list line's bullet, level with the middle of its words and large enough to click.
private struct ViewListDot: View {
    static let width: CGFloat = 12
    static let gap: CGFloat = 8
    static let portrait: CGFloat = 18
    let color: Color?

    /// How far in a line's words start.
    static func inset(_ line: ViewElement) -> CGFloat {
        switch line.elements.first?.type {
        case "Bullet": width + gap
        case "Image": portrait + gap
        default: 0
        }
    }

    var body: some View {
        // Its left edge is the list's.
        Text(verbatim: "\u{2007}").frame(width: Self.width)
            .overlay(alignment: .leading) { ViewDot(color: color ?? .secondary) }
            .contentShape(.rect.inset(by: -6))
    }
}

/// The words of a list line that open its page. They look like the line's other words until pointed at.
private struct ViewListLink: View {
    let element: ViewElement
    let context: ViewContext
    @State private var isHovered = false

    var body: some View {
        Button {
            if let to = element.string("to") { context.host.open(to) }
        } label: {
            ViewIconLabel(symbol: element.symbol) { ViewItems(items: element.children, context: context, container: .row) }
                .foregroundStyle(isHovered ? AnyShapeStyle(.tint) : AnyShapeStyle(.primary))
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .accessibilityAddTraits(.isLink)
        .disabled(element.string("to") == nil)
    }
}

private struct ViewBullet: View {
    let element: ViewElement
    let context: ViewContext

    var body: some View {
        let value = element.props["value"]
        ViewDotted(color: Color(viewHex: element.string("color") ?? ViewValue.color(value)) ?? .secondary,
                   text: ViewValue.text(value, people: context.host.personName))
    }
}

/// A value's name after its dot, when it has a color.
private struct ViewDotted: View {
    let color: Color?
    let text: String

    var body: some View {
        HStack(spacing: 5) {
            if let color { ViewDot(color: color).accessibilityHidden(true) }
            Text(text)
        }
    }
}

private struct ViewDot: View {
    static let size: CGFloat = 8
    let color: Color

    var body: some View { Circle().fill(color).frame(width: Self.size, height: Self.size) }

    /// The dot as a native menu takes it: a picture, which keeps its color, with the room before the
    /// words that a pop-up button leaves out.
    @MainActor
    static func menuImage(_ color: Color) -> Image {
        let size = CGSize(width: Self.size + 4, height: Self.size), dot = CGRect(x: 0, y: 0, width: Self.size, height: Self.size)
        #if os(macOS)
        let image = NSImage(size: size, flipped: false) { _ in NSColor(color).setFill(); NSBezierPath(ovalIn: dot).fill(); return true }
        image.isTemplate = false
        return Image(nsImage: image)
        #else
        let image = UIGraphicsImageRenderer(size: size).image { _ in UIColor(color).setFill(); UIBezierPath(ovalIn: dot).fill() }
        return Image(uiImage: image.withRenderingMode(.alwaysOriginal))
        #endif
    }
}

extension Color {
    /// A color as rows store it: `#rgb` or `#rrggbb`.
    init?(viewHex text: String?) {
        guard let text, text.hasPrefix("#"), text.dropFirst().allSatisfy(\.isHexDigit) else { return nil }
        var digits = String(text.dropFirst())
        if digits.count == 3 { digits = digits.map { "\($0)\($0)" }.joined() }
        guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return nil }
        self.init(red: Double(value >> 16 & 0xff) / 255, green: Double(value >> 8 & 0xff) / 255, blue: Double(value & 0xff) / 255)
    }
}
