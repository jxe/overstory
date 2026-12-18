import Foundation

/// JSON read fields, including unknown extensions, are data rather than mutation semantics.
public indirect enum ProtocolReadValue: Codable, Sendable, Equatable {
    case null, bool(Bool), number(Double), string(String), array([ProtocolReadValue]), object([String: ProtocolReadValue])
    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let n = try? c.decode(Double.self), n.isFinite { self = .number(n) }
        else if let a = try? c.decode([ProtocolReadValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: ProtocolReadValue].self)) }
    }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }
    var text: String? { if case .string(let s) = self { return s }; return nil }
    var fields: [String: ProtocolReadValue]? { if case .object(let v) = self { return v }; return nil }
    var items: [ProtocolReadValue]? { if case .array(let a) = self { return a }; return nil }
}

public struct ProtocolDecisionPageContract: Codable, Sendable, Equatable {
    public let fields: [String: ProtocolReadValue]
    public init(from decoder: Decoder) throws { fields = try decoder.singleValueContainer().decode([String: ProtocolReadValue].self); try AcceptedReadValidation.inspection(fields) }
    public func encode(to encoder: Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(fields) }
    public func validateContext(tree: String, state: String, root: String) throws {
        // A decision page names the update whose state it inspects.
        for (k,v) in [("tree",tree),(fields["commitId"] == nil ? "update" : "commitId",state),("root",root)] { try AcceptedReadValidation.check(AcceptedReadValidation.equal(fields[k], .string(v))) }
    }
}
enum AcceptedReadValidation {
    typealias Obj = [String: ProtocolReadValue]
    static func check(_ ok: Bool) throws { if !ok { throw ProtocolValidationError.invalidValue("Invalid accepted-state contract") } }
    static func object(_ v: ProtocolReadValue?) throws -> Obj { guard let o=v?.fields else { throw ProtocolValidationError.invalidValue("Expected object") }; return o }
    static func array(_ v: ProtocolReadValue?) throws -> [ProtocolReadValue] { guard let a=v?.items else { throw ProtocolValidationError.invalidValue("Expected array") }; return a }
    static func string(_ v: ProtocolReadValue?) throws -> String { guard let s=v?.text else { throw ProtocolValidationError.invalidValue("Expected string") }; return s }
    static func equal(_ a: ProtocolReadValue?, _ b: ProtocolReadValue?) -> Bool { guard let a=a?.text, let b=b?.text else { return false }; return a.utf8.elementsEqual(b.utf8) }
    static func required(_ v: Obj, _ names: [String]) throws { try check(names.allSatisfy { v[$0] != nil }) }
    static func token(_ v: ProtocolReadValue?) throws { let s=try string(v); try check(!s.isEmpty && s.utf8.count<=1024) }
    static func id(_ v: ProtocolReadValue?) throws { try check(v?.text.map(ProtocolSourceOperation.validID)==true) }
    static func hash(_ v: ProtocolReadValue?) throws {
        let s=try string(v); try check(s.utf8.count==71 && s.hasPrefix("sha256:") && s.dropFirst(7).utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) })
    }
    static func ids(_ v: ProtocolReadValue?, nonempty: Bool=false) throws {
        let a=try array(v); try check(!nonempty || !a.isEmpty); for x in a { try id(x) }; try check(Set(a.map { $0.text! }).count==a.count)
    }
    static func reference(_ v: ProtocolReadValue?, entry: Bool=false) throws {
        guard let v else { try check(false); return }
        let bytes=try JSONEncoder().encode(v)
        try ProtocolAuthoredRequestIntent.validateMaterialReference(JSONDecoder().decode(ProtocolSemanticValue.self,from:bytes),entry:entry)
    }
    static func contributions(_ raw: ProtocolReadValue?) throws {
        let a=try array(raw); var seen=Set<String>()
        for raw in a {
            let c=try object(raw); try required(c,["change","operation"]); try id(c["change"])
            if c["operation"] != .null { try id(c["operation"]) }
            let key=c["change"]!.text!+":"+(c["operation"]!.text ?? ":")
            try check(seen.insert(key).inserted)
        }
    }
    static func page(_ v: Obj, _ field: String) throws -> [ProtocolReadValue] {
        try required(v,["tree","update",field,"next"]); try token(v["tree"]); try token(v["update"])
        let a=try array(v[field]); if v["next"] != .null { try token(v["next"]); try check(!a.isEmpty) }; return a
    }
    static func state(_ v: Obj) throws {
        try required(v,["id","tree","root","previous","acceptedAt","subject","conflicted"])
        try token(v["id"]); try token(v["tree"]); try hash(v["root"])
        guard case .number(let t)=v["acceptedAt"], case .bool=v["conflicted"] else { try check(false); return }
        try check(t>=0 && t<=9_007_199_254_740_991 && t.rounded()==t)
        if v["subject"] != .null { try token(v["subject"]) }
        // An accepted state is { update, root }.
        if v["previous"] != .null { let p=try object(v["previous"]); try required(p,["update","root"]); try check(p["id"] == nil); try token(p["update"]); try hash(p["root"]); try check(!equal(p["update"],v["id"])) }
    }
    private struct ProtocolSource: Hashable { let change: String; let index: Int? }

    private static func nodeAddress(_ raw: ProtocolReadValue, placement: Bool) throws {
        let address = try object(raw)
        try check(address.keys.allSatisfy { $0 == "path" || (!placement && $0 == "range") })
        let path = try array(address["path"] ?? .array([]))
        try check(path.count <= 256 && (!placement || !path.isEmpty) && (address["path"] == nil || !path.isEmpty))
        for part in path { try NodeObjectCodec.validateName(string(part)) }
        if let range = address["range"] {
            let bounds = try array(range)
            guard bounds.count == 2, case .number(let lo) = bounds[0], case .number(let hi) = bounds[1],
                  lo >= 0, lo <= hi, hi <= 9007199254740991, lo.rounded() == lo, hi.rounded() == hi else {
                throw ProtocolValidationError.invalidValue("Invalid affected text range")
            }
        }
    }

    static func inspection(_ v: Obj) throws {
        let node = v["commitId"] != nil
        func decisionID(_ value: ProtocolReadValue?) throws {
            if node { try hash(value) } else { try id(value) }
        }
        var envelope = v
        if node {
            try check(v["update"] == nil)
            envelope["update"] = v["commitId"]
        }
        let decisions=try page(envelope,"decisions"); try required(v,["root","conflicted"]); try hash(v["root"])
        guard case .bool(let conflicted)=v["conflicted"] else { try check(false); return }
        if !conflicted { try check(decisions.isEmpty && v["next"] == .null) }
        var seen=Set<String>()
        for raw in decisions {
            let d=try object(raw); try required(d,["id","kind","affected","selected","alternatives","dependencies"]); try check(d["actions"] == nil)
            try decisionID(d["id"]); try check(seen.insert(d["id"]!.text!).inserted); try token(d["kind"]); try decisionID(d["selected"])
            let affected = try array(d["affected"])
            try check(!affected.isEmpty)
            if node {
                try check(affected.count == 1 && ["text", "file", "property", "field", "typed-node"].contains(d["kind"]?.text ?? ""))
            }
            for r in affected {
                if node { try nodeAddress(r, placement: false) } else { try reference(r) }
            }
            let dependencies = try array(d["dependencies"])
            for dependency in dependencies { try decisionID(dependency) }
            try check(Set(dependencies.compactMap(\.text)).count == dependencies.count && !dependencies.contains(d["id"]!))
            // A field choice, and only one, names its row field (spec 01 §1.2.3).
            let field=d["kind"] == .string("field")
            let selector = node ? "child" : "row"
            try check((d[selector] != nil)==field)
            if field {
                let row=try object(d[selector]); try check(row.count==3); try required(row,[node ? "table" : "model","key","field"])
                func name(_ x: ProtocolReadValue?) throws {
                    let s=try string(x)
                    try check(s.range(of: #"^[A-Za-z_][A-Za-z0-9_]{0,127}$"#, options: .regularExpression) != nil)
                }
                try name(row[node ? "table" : "model"]); let key=try string(row["key"]); try check(!key.isEmpty && key.utf8.count<=4096)
                if row["field"] != .null { try name(row["field"]) }
            }
            // A property choice names its page's property the same way.
            try check((d["property"] != nil)==(d["kind"] == .string("property")))
            if d["kind"] == .string("property") {
                let property=try string(d["property"]); try check(!property.isEmpty && property != "id" && !property.contains("\0"))
            }
            let alternatives=try array(d["alternatives"]); try check(alternatives.count>=2); var names=Set<String>()
            for raw in alternatives {
                let a=try object(raw); try required(a,["id","revision","value","contributions"]); try decisionID(a["id"]); try decisionID(a["revision"])
                try check(names.insert(a["id"]!.text!).inserted)
                if node {
                    var sources = Set<ProtocolSource>()
                    for source in try array(a["contributions"]) {
                        let c = try object(source)
                        try hash(c["changeId"])
                        let index: Int?
                        switch c["operation"] {
                        case .null: index = nil
                        case .number(let n) where n >= 0 && n < 1024 && n.rounded() == n: index = Int(n)
                        default: throw ProtocolValidationError.invalidValue("Invalid operation index")
                        }
                        try check(sources.insert(ProtocolSource(change: try string(c["changeId"]), index: index)).inserted)
                    }
                } else { try contributions(a["contributions"]) }
                let value=try object(a["value"]); try check(value.count==1); let kind=value.keys.first!
                if node && kind != "absent" {
                    let expected = d["kind"]?.text
                    try check(kind == (expected == "text" || expected == "file" ? expected : "value"))
                }
                switch kind {
                case "text": _=try string(value["text"])
                case "file","page","directory": try hash(value[kind])
                case "tree": try token(value["tree"])
                case "absent": try check(value["absent"] == .bool(true))
                case "value": try check(node || d["kind"] == .string("field") || d["kind"] == .string("property"))
                default: try check(false)
                }
                if let placement=a["placement"] {
                    if node {
                        try check(kind == "file")
                        try nodeAddress(placement, placement: true)
                        continue
                    }
                    try check(["file","page","directory","tree"].contains(kind)); let p=try object(placement); try required(p,["parent","name"]); try reference(p["parent"],entry:true)
                    try reference(.object(["path":.string("/"),"object":v["root"]!,"within":.array([p["name"]!])]))
                }
            }
            try check(names.contains(d["selected"]!.text!))
        }
    }
}
