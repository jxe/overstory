import Foundation

/// Why a view can't be drawn on this device. The host may still draw it, and says what is wrong with it.
public struct BeetleFailure: Error, Sendable, Equatable {
    public enum Code: String, Sendable {
        case missing, invalid
        /// The file, or one it uses, doesn't read.
        case broken
        /// No `view for` its table draws the row, which then shows its plain page.
        case noView = "no-view"
    }

    public var code: Code
    public var message: String
    /// The file at fault, when the code is.
    public var path: String?

    init(_ code: Code, _ message: String, path: String? = nil) {
        self.code = code
        self.message = message
        self.path = path
    }
}

/// A tree's files by logical path, such as `/Profile.beetle`; nil where there is none.
public typealias BeetleFiles = [String: String]

enum BeetlePath {
    static func directory(_ path: String) -> String {
        guard let slash = path.lastIndex(of: "/"), slash > path.startIndex else { return "/" }
        return String(path[..<slash])
    }

    static func resolve(_ path: String, from: String) -> String {
        if path.hasPrefix("overstory:") { return path }
        var parts = path.hasPrefix("/") ? [] : directory(from).split(separator: "/").map(String.init)
        for part in path.split(separator: "/") where part != "." {
            if part == ".." { _ = parts.popLast() } else { parts.append(String(part)) }
        }
        return "/" + parts.joined(separator: "/")
    }

    static func isSchema(_ path: String) -> Bool { path.hasSuffix("/schema.beetle") }

    /// The `schema.beetle` paths that could bind a file's tables, nearest first.
    static func schemas(above path: String) -> [String] {
        if isSchema(path) { return [path] }
        var result: [String] = []
        var folder = directory(path)
        while true {
            result.append((folder == "/" ? "" : folder) + "/schema.beetle")
            if folder == "/" { return result }
            folder = directory(folder)
        }
    }

    /// The name a `.beetle` file's unnamed view takes when used: its node's name, if that is a name.
    static func viewName(_ path: String) -> String? {
        if isSchema(path) { return nil }
        var base = path.hasSuffix(".beetle") ? String(path.dropLast(7)) : path
        if base.hasSuffix("/_index") { base = String(base.dropLast(7)) }
        let name = base.split(separator: "/").last.map(String.init) ?? ""
        return name.wholeMatch(of: /[A-Za-z_][A-Za-z0-9_]*/) == nil ? nil : name
    }

    /// The table whose rows `name` draws, when it is `for:Table`.
    static func table(drawnBy name: String) -> String? { name.hasPrefix("for:") ? String(name.dropFirst(4)) : nil }

    /// Whether a link starts with a scheme, `https:` or `overstory:`.
    private static func hasScheme(_ link: String) -> Bool {
        let bytes = link.utf8
        func isLetter(_ byte: UInt8) -> Bool { (65...90).contains(byte) || (97...122).contains(byte) }
        guard let end = bytes.firstIndex(where: { !(isLetter($0) || (48...57).contains($0) || $0 == 43 || $0 == 45 || $0 == 46) }) else { return false }
        return end > bytes.startIndex && bytes[end] == 58 && isLetter(bytes[bytes.startIndex])
    }

    /// A link written in the file `from`, as the file `to`, whose view is drawn, would write it.
    static func link(_ link: String, from: String, to: String) -> String {
        let here = directory(to)
        if directory(from) == here || link.isEmpty || "/?#".contains(link.first!) || hasScheme(link) { return link }
        let end = link.firstIndex { $0 == "?" || $0 == "#" } ?? link.endIndex
        let path = String(link[..<end])
        let target = resolve(path, from: from).split(separator: "/", omittingEmptySubsequences: false).dropFirst().map(String.init)
        let base = here.split(separator: "/").map(String.init)
        var shared = 0
        while shared < base.count, shared < target.count - 1, base[shared] == target[shared] { shared += 1 }
        return (base[shared...].map { _ in ".." } + target[shared...]).joined(separator: "/") + (path.hasSuffix("/") ? "/" : "") + link[end...]
    }
}

/// A file with every name its code uses resolved: what the evaluator runs. This is the part of
/// `packages/beetle/src/check.ts` that binds names. It finds no type errors; the host does.
struct BeetleProgram: Sendable {
    /// What a name written where a table goes means.
    enum Model: Sendable {
        /// A collection's table, by the schema it is in and its own name there.
        case data(schema: String, name: String)
        case enumeration(schema: String?, name: String)
        case person
        case state
    }

    let path: String
    /// By the name this file uses; `from` is the file that declares it.
    private(set) var views: [String: (view: BeetleView, from: String)] = [:]
    private(set) var rules: [String: (rules: [BeetleRule], from: String)] = [:]
    private(set) var mutations: [String: (mutation: BeetleMutation, from: String)] = [:]
    private(set) var models: [String: Model] = [:]
    /// Enum value names, to the enums that have each.
    private(set) var enumValues: [String: [String]] = [:]
    /// The bound collection schemas' paths, in the order they were bound.
    private(set) var schemas: [String] = []
    /// The file's unnamed views from the top; a bare element in a page's block is one.
    private(set) var unnamed: [BeetleView] = []
    /// The file's `view for` declarations from the top, which draw its tables' rows.
    private(set) var rowViews: [BeetleView] = []
    /// What the file declares, with what each `let` stands for written out where it is used.
    private(set) var written: [BeetleDeclaration] = []

    init(path: String, files: BeetleFiles, parsed: inout BeetleSources) throws {
        self.path = path
        models["Person"] = .person
        let own = try parsed.declarations(path, files)
        var owners: [String: BeetleRules] = [:]
        if let schema = BeetlePath.schemas(above: path).first(where: { files[$0] != nil }) { try bind(schema, &parsed, files) }
        for case .use(let use) in own {
            let target = BeetlePath.resolve(use.path, from: path)
            guard target != path, files[target] != nil else {
                throw BeetleFailure(.broken, "There is no file at \(target)", path: path)
            }
            // What its `let`s stand for is written out, in its own terms.
            let program = try parsed.program(target, files)
            let used = program.written
            owners[target] = program.rules
            if BeetlePath.isSchema(target) { try bind(target, &parsed, files) }
            let isSchema = BeetlePath.isSchema(target)
            var offered = BeetleNames(used, from: target, tables: !isSchema)
            if let first = offered.unnamed.first, target.hasSuffix(".beetle"), use.picks != nil || BeetlePath.viewName(target) != nil {
                offered.views[use.picks == nil ? BeetlePath.viewName(target)! : "view"] = (first, target)
            }
            func take(_ name: String, as given: String) -> Bool {
                var found = false
                if let view = offered.views[name] { views[given] = view; found = true }
                if let rule = offered.rules[name] { rules[given] = rule; found = true }
                if let mutation = offered.mutations[name] { mutations[given] = mutation; found = true }
                if let table = offered.tables.first(where: { $0.name == name }) { add(table, as: given); found = true }
                // A schema's own table, under another name here.
                if isSchema, let model = models[name] { models[given] = model; found = true }
                return found
            }
            if let picks = use.picks {
                for pick in picks where !take(pick.name, as: pick.as) {
                    throw BeetleFailure(.broken, "\(target) declares no \(pick.name)", path: path)
                }
            } else {
                for name in Set(offered.views.keys).union(offered.rules.keys).union(offered.mutations.keys).union(offered.tables.map(\.name)) { _ = take(name, as: name) }
            }
            // A used file's own schemas bind their tables here too.
            for case .use(let inner) in used {
                let schema = BeetlePath.resolve(inner.path, from: target)
                if BeetlePath.isSchema(schema) { try bind(schema, &parsed, files) }
            }
        }
        rules.merge(BeetleNames(own, from: path, tables: false).rules) { $1 }
        var lets = BeetleLets(path: path, rules: rules, owners: owners)
        written = try own.map { declaration in
            switch declaration {
            case .view(let view): .view(try lets.written(view))
            case .element(let element): .element(try lets.written(element))
            case .rule(let rule): .rule(try lets.written(rule))
            case .use, .mutation, .table: declaration
            }
        }
        rules = lets.rules
        let names = BeetleNames(written, from: path, tables: !BeetlePath.isSchema(path))
        views.merge(names.views) { $1 }
        rules.merge(names.rules) { $1 }
        mutations.merge(names.mutations) { $1 }
        for table in names.tables { add(table, as: table.name) }
        unnamed = names.unnamed
        rowViews = names.rowViews
    }

    private mutating func add(_ table: BeetleTable, as name: String) {
        switch table.kind {
        case .data: break
        case .state: models[name] = .state
        case .enumeration:
            models[name] = .enumeration(schema: nil, name: table.name)
            for value in table.values where enumValues[value]?.contains(table.name) != true { enumValues[value, default: []].append(table.name) }
        }
    }

    private mutating func bind(_ path: String, _ parsed: inout BeetleSources, _ files: BeetleFiles) throws {
        if schemas.contains(path) { return }
        let schema = try parsed.schema(path, files)
        schemas.append(path)
        // What holds the schema's own fields of people is never named: its rows are those people.
        for model in schema.result.models where model.name != "Person" && !model.people && models[model.name] == nil {
            if model.rows == .fixed {
                models[model.name] = .enumeration(schema: path, name: model.name)
                for row in model.schemaRows where enumValues[row.name]?.contains(model.name) != true { enumValues[row.name, default: []].append(model.name) }
            } else { models[model.name] = .data(schema: path, name: model.name) }
        }
    }

    /// Whether anything but the row a data view's braces are about gives `name` a meaning.
    func resolves(_ name: String) -> Bool {
        ["me", "community", "page", "now", "today"].contains(name) || models[name] != nil || enumValues[name] != nil
            || mutations[name] != nil || views[name] != nil || rules[name] != nil
    }

    /// The view an address names: `""` for the file's unnamed view, `#n` for a page's n-th, and
    /// `for:Table` for the first of the views that draw a table's rows.
    func view(_ name: String) -> BeetleView? {
        if let table = BeetlePath.table(drawnBy: name) { return rowViews.first { $0.rows?.table == table } }
        if name.isEmpty { return unnamed.first }
        if name.hasPrefix("#") {
            guard let number = Int(name.dropFirst()), unnamed.indices.contains(number - 1) else { return nil }
            return unnamed[number - 1]
        }
        return views[name]?.view
    }
}

/// What a file declares, by name.
private struct BeetleNames {
    var views: [String: (view: BeetleView, from: String)] = [:]
    var rules: [String: (rules: [BeetleRule], from: String)] = [:]
    var mutations: [String: (mutation: BeetleMutation, from: String)] = [:]
    var tables: [BeetleTable] = []
    var unnamed: [BeetleView] = []
    var rowViews: [BeetleView] = []

    init(_ declarations: [BeetleDeclaration], from path: String, tables includesTables: Bool) {
        for declaration in declarations {
            switch declaration {
            case .view(let view) where view.rows != nil: rowViews.append(view)
            case .view(let view):
                if let name = view.name { if views[name] == nil { views[name] = (view, path) } } else { unnamed.append(view) }
            case .element(let element): unnamed.append(BeetleView(name: nil, parameters: [], body: element))
            case .rule(let rule): rules[rule.name, default: ([], path)].rules.append(rule)
            case .mutation(let mutation): if mutations[mutation.name] == nil { mutations[mutation.name] = (mutation, path) }
            case .table(let table): if includesTables { tables.append(table) }
            case .use: break
            }
        }
    }
}

/// The files read so far, each parsed once, and the schemas among them, checked once.
struct BeetleSources: Sendable {
    private(set) var parsed: [String: [BeetleDeclaration]] = [:]
    private(set) var schemas: [String: BeetleSchema] = [:]
    private var programs: [String: BeetleProgram] = [:]
    /// The files whose programs are being read, each used by the one before.
    private var reading: [String] = []

    /// A file with every name it uses resolved, read once.
    mutating func program(_ path: String, _ files: BeetleFiles) throws -> BeetleProgram {
        if let found = programs[path] { return found }
        if reading.contains(path) { throw BeetleFailure(.broken, "\(path) uses itself, directly or through others", path: path) }
        reading.append(path)
        defer { reading.removeLast() }
        let found = try BeetleProgram(path: path, files: files, parsed: &self)
        programs[path] = found
        return found
    }

    mutating func declarations(_ path: String, _ files: BeetleFiles) throws -> [BeetleDeclaration] {
        if let found = parsed[path] { return found }
        guard let text = files[path] else { throw BeetleFailure(.broken, "There is no file at \(path)", path: path) }
        do {
            let found = try path.hasSuffix(".md") ? BeetleParser.declarations(page: text) : BeetleParser.declarations(text)
            parsed[path] = found
            return found
        } catch let error as BeetleSyntaxError {
            throw BeetleFailure(.broken, "Line \(error.line): \(error.message)", path: path)
        }
    }

    mutating func schema(_ path: String, _ files: BeetleFiles) throws -> BeetleSchema {
        if let found = schemas[path] { return found }
        guard let text = files[path] else { throw BeetleFailure(.broken, "There is no schema at \(path)", path: path) }
        let result = compileCollectionSchema(text)
        if let problem = result.diagnostics.first { throw BeetleFailure(.broken, "Line \(problem.line): \(problem.message)", path: path) }
        do {
            var found = try BeetleSchema(result)
            for case .table(let table) in try declarations(path, files) { found.firstValues.merge(table.firstValues) { first, _ in first } }
            schemas[path] = found
            return found
        } catch let error as SchemaLayoutError { throw BeetleFailure(.broken, error.message, path: path) }
    }
}
