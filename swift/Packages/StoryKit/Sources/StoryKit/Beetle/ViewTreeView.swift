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

    public init(tree: [ViewTreeItem], host: ViewTreeHost) {
        self.tree = tree
        self.host = host
    }

    public var body: some View {
        ViewColumnLayout(spacing: ViewLayoutFacts.Step.medium.points, fills: true) {
            ViewItems(items: tree, context: ViewContext(host: host), container: .root)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
        ViewGradually(items: identified) { child in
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

/// A list's items, a long one's a batch a frame, so that the first of them show at once.
private struct ViewGradually<Item: Identifiable, Content: View>: View where Item.ID == String {
    let items: [Item]
    @ViewBuilder let content: (Item) -> Content
    @State private var batches = ViewBatches()

    var body: some View {
        let ids = items.map(\.id)
        ForEach(items.prefix(batches.count(of: ids))) { content($0) }
        // Only a list with something left to draw, or to remember, has this last item.
        let next = { var next = batches; next.advance(past: ids); return next }()
        if next != batches {
            Color.clear.frame(width: 0, height: 0).accessibilityHidden(true)
                .task(id: next) {
                    // A frame for what is drawn to show, and for the reader's scrolling.
                    try? await Task.sleep(for: .milliseconds(16))
                    if !Task.isCancelled { batches = next }
                }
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
            .frame(maxWidth: fillsWidth ? .infinity : nil, maxHeight: fillsHeight ? .infinity : nil, alignment: .topLeading)
            .padding(facts.padding.points)
            .modifier(ViewRoleModifier(role: facts.role))
            .modifier(ViewWidthModifier(minimum: facts.minWidth.map { $0 * em }, maximum: facts.maxWidth.map { $0 * em }))
            .layoutValue(key: ViewFlowItem.self, value: ViewFlowItem(grow: facts.grow, placement: container == .root ? .start : facts.placement))
    }

    @ViewBuilder
    private func content(_ facts: ViewLayoutFacts, fillsWidth: Bool) -> some View {
        switch element.type {
        case "Text":
            if element.flag("editable") {
                ViewTextControl(element: element, context: context, isPlain: true)
            } else {
                Text(element.text)
            }
        case "Markdown":
            let lines: Int? = if case let .number(count)? = element.props["lines"], count >= 1, count < 10_000 { Int(count) } else { nil }
            context.host.markdown(element.string("source") ?? "", lines)
        case "Link":
            Button {
                if let to = element.string("to") { context.host.open(to) }
            } label: {
                ViewIconLabel(symbol: element.symbol) { children(facts, fills: fillsWidth) }
            }
            .buttonStyle(.plain)
            .foregroundStyle(.tint)
            .accessibilityAddTraits(.isLink)
            .disabled(element.string("to") == nil)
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
        case "Rows":
            ViewRowsView(rows: ViewRows(element), context: context, spacing: facts.spacing.points)
        case "Bullet":
            ViewBullet(element: element, context: context)
        case "People":
            HStack(spacing: -4) {
                ForEach(ViewValue.people(element.props["value"]), id: \.self) { person in
                    context.host.portrait(person).accessibilityLabel(context.host.personName(person) ?? "Person")
                }
            }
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
            // `Column`, and a type this version doesn't know, whose children still read.
            children(facts, fills: fillsWidth)
        }
    }

    private func children(_ facts: ViewLayoutFacts, fills: Bool) -> some View {
        ViewColumnLayout(spacing: facts.spacing.points, fills: fills) {
            ViewItems(items: element.children, context: context, container: .column)
        }
    }
}

private struct ViewWidthModifier: ViewModifier {
    var minimum: CGFloat?
    var maximum: CGFloat?

    func body(content: Content) -> some View {
        if minimum == nil, maximum == nil {
            content
        } else {
            ViewWidthBounds(minimum: minimum, maximum: maximum) { content }
        }
    }
}

/// How this client draws the roles a `style` names.
private struct ViewRoleModifier: ViewModifier {
    var role: ViewLayoutFacts.Role?

    func body(content: Content) -> some View {
        switch role {
        case nil:
            content
        case .heading:
            content.font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
        case .secondary:
            content.foregroundStyle(.secondary)
        case .card:
            content
                .padding(12)
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10))
                .overlay { RoundedRectangle(cornerRadius: 10).strokeBorder(.quaternary) }
        case .tag:
            content
                .font(.caption)
                .padding(.horizontal, 7)
                .padding(.vertical, 2)
                .background(.quaternary.opacity(0.6), in: Capsule())
        }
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

    /// Run the control's mutation with the new value.
    func commit(_ value: JSONValue, run: ViewActionRun) async {
        guard let action else { return }
        await run.start(action.call.giving([action.parameter: value]), then: element.props["then"], host: context.host)
    }
}

private struct ViewTextControl: View {
    let element: ViewElement
    let context: ViewContext
    /// An editable `Text` reads as text until it is edited.
    let isPlain: Bool
    @State private var run = ViewActionRun()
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
                    .disabled(run.isRunning)
                    .onSubmit { submit(shown) }
                    .onChange(of: isFocused) { _, focused in
                        if binding.state != nil { before = focused ? shown : nil }
                        if !focused { commit(shown) }
                    }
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
            if let error = binding.error(run) { ViewErrorText(message: error) }
        }
    }

    @ViewBuilder
    private func field(shown: String) -> some View {
        let text = Binding(
            get: { draft ?? shown },
            set: { typed in if !binding.setAtOnce(.string(typed)) { draft = typed } })
        if isPlain {
            TextField(element.string("placeholder") ?? "", text: text).textFieldStyle(.plain)
        } else {
            TextField(element.string("placeholder") ?? "", text: text).textFieldStyle(.roundedBorder)
                // Beside other things in a row it has a width of its own, whatever is typed.
                .frame(minWidth: 100, idealWidth: 220, maxWidth: .infinity)
        }
    }

    private func submit(_ shown: String) {
        if binding.formName != nil {
            Task { await context.form?.submit() }
        } else {
            commit(shown)
        }
    }

    /// The new text stays shown while its mutation runs, and goes back to the field's on an error.
    private func commit(_ shown: String) {
        guard let typed = draft, !run.isRunning else { return }
        guard typed != shown else { draft = nil; return }
        Task {
            await binding.commit(.string(typed), run: run)
            draft = nil
        }
    }
}

private struct ViewToggle: View {
    let element: ViewElement
    let context: ViewContext
    @State private var run = ViewActionRun()
    @State private var pending: Bool?

    var body: some View {
        let binding = ViewControlBinding(element: element, context: context)
        let shown = binding.value == .bool(true)
        VStack(alignment: .leading, spacing: 4) {
            Toggle(isOn: Binding(get: { pending ?? shown }, set: { value in
                if binding.setAtOnce(.bool(value)) { return }
                pending = value
                Task {
                    await binding.commit(.bool(value), run: run)
                    pending = nil
                }
            })) {
                let words = ViewItems(items: element.children, context: context, container: .row)
                if let symbol = element.symbol {
                    ViewToggleLabel(symbol: symbol, isOn: pending ?? shown) { HStack(spacing: 6) { words } }
                        .accessibilityLabel(element.spokenWithSymbol)
                } else {
                    words
                }
            }
                .modifier(ViewToggleShape(isButton: element.string("icon") != nil))
                .disabled(!binding.isEditable || run.isRunning)
            if let error = binding.error(run) { ViewErrorText(message: error) }
        }
    }
}

/// A toggle with an icon is a button whose symbol is filled while it is on (Beetle, "Icons"), with
/// no border, as the heart in Photos.
private struct ViewToggleShape: ViewModifier {
    let isButton: Bool

    func body(content: Content) -> some View {
        if isButton { content.toggleStyle(.button).buttonStyle(ViewToggleButtonStyle()) } else { content }
    }
}

private struct ViewToggleButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    /// What a finger needs. It reaches past the button, which takes only its own room in a row.
    #if os(iOS)
    private static let target: CGFloat = 44
    #else
    private static let target: CGFloat = 24
    #endif

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed || !isEnabled ? 0.5 : 1)
            .background { Color.clear.frame(minWidth: Self.target, minHeight: Self.target).contentShape(Rectangle()) }
    }
}

private struct ViewToggleLabel<Title: View>: View {
    let symbol: String
    let isOn: Bool
    @ViewBuilder let title: Title
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    var body: some View {
        let quiet = AnyShapeStyle(isHovered && isEnabled ? .primary : .secondary)
        Label { title.foregroundStyle(quiet) } icon: {
            // Both are measured, so nothing beside it moves when one takes the other's place.
            ZStack {
                Image(systemName: symbol).symbolVariant(.fill).opacity(isOn ? 1 : 0).foregroundStyle(.tint)
                Image(systemName: symbol).opacity(isOn ? 0 : 1).foregroundStyle(quiet)
            }
            .accessibilityHidden(true)
        }
        .labelStyle(ViewIconLabelStyle())
        .onHover { isHovered = $0 }
    }
}

private struct ViewPicker: View {
    let element: ViewElement
    let context: ViewContext
    @State private var run = ViewActionRun()
    @State private var pending: JSONValue?

    private struct Option: Identifiable {
        var id: Int
        var value: JSONValue
        var label: String
    }

    var body: some View {
        let binding = ViewControlBinding(element: element, context: context)
        let given: [JSONValue] = if case let .array(options)? = element.props["options"] { options } else { [] }
        let options = given.enumerated().map { index, option in
            Option(id: index, value: ViewValue.input(option), label: ViewValue.text(option, people: context.host.personName))
        }
        let shown = pending ?? binding.value
        VStack(alignment: .leading, spacing: 4) {
            Picker(selection: Binding(get: { options.first { $0.value == shown }?.id ?? -1 }, set: { id in
                guard let option = options.first(where: { $0.id == id }) else { return }
                // State keeps the option as it is, a row or an enum's value among them.
                if binding.setAtOnce(given[id]) { return }
                pending = option.value
                Task {
                    await binding.commit(option.value, run: run)
                    pending = nil
                }
            })) {
                // A value that isn't an option still shows, and nothing chosen says so.
                if !options.contains(where: { $0.value == shown }) {
                    let text = ViewValue.text(element.props["value"] ?? shown, people: context.host.personName)
                    Text(text.isEmpty ? "Choose…" : text).tag(-1)
                }
                ForEach(options) { Text($0.label).tag($0.id) }
            } label: {
                ViewItems(items: element.children, context: context, container: .row)
            }
            .fixedSize()
            .disabled(!binding.isEditable || run.isRunning)
            if let error = binding.error(run) { ViewErrorText(message: error) }
        }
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

    private struct Line: Identifiable {
        var id: String
        var element: ViewElement
    }

    var body: some View {
        VStack(alignment: .leading, spacing: rows.isNative ? 0 : spacing) {
            ForEach(Array(rows.groups.enumerated()), id: \.offset) { index, group in
                if let value = group.value {
                    ViewGroupHeading(value: value, context: context).padding(.top, index == 0 ? 0 : 12)
                }
                ViewGradually(items: group.lines.enumerated().map { Line(id: String($0), element: $1) }) { line in
                    if rows.isNative {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            ViewItems(items: line.element.children, context: context, container: .row)
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 5)
                        Divider()
                    } else {
                        ViewRowLayout(spacing: spacing, fills: true) {
                            ViewItems(items: line.element.children, context: context, container: .row)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct ViewBullet: View {
    let element: ViewElement
    let context: ViewContext

    var body: some View {
        let value = element.props["value"]
        let own: String? = if case let .object(fields)? = value, case let .string(color)? = fields["color"] { color } else { nil }
        HStack(spacing: 5) {
            Circle().fill(Color(viewHex: element.string("color") ?? own) ?? .secondary).frame(width: 8, height: 8)
            Text(ViewValue.text(value, people: context.host.personName))
        }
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
