import Foundation

/// A view to follow: where it is declared, its name (`#n` for a page's nth unnamed view) and its
/// input. `id` names it in the answers.
public struct ProtocolViewMount: Sendable, Hashable {
    public var id: String
    public var path: String
    public var name: String
    /// Each parameter's values, as a query string gives them: one is its text, several a list.
    public var input: [String: [String]]
    /// Whether this device draws the view from rows it has, and asks the host only if it may.
    public var isDrawnHere: Bool

    public init(id: String, path: String, name: String, input: [String: [String]] = [:], isDrawnHere: Bool = false) {
        self.id = id
        self.path = path
        self.name = name
        self.input = input
        self.isDrawnHere = isDrawnHere
    }
}

/// The body of a views request, asking for evaluated trees of what this device doesn't draw.
struct ProtocolViewsRequest: Encodable {
    var tree: String
    var views: [ProtocolViewMount]

    private struct Mount: Encodable {
        struct Handle: Encodable { var tree: String; var path: String; var name: String }
        var id: String
        var handle: Handle
        var input: [String: Value]
        var form: String
        enum Value: Encodable {
            case one(String), many([String])
            func encode(to encoder: Encoder) throws {
                var container = encoder.singleValueContainer()
                switch self {
                case let .one(text): try container.encode(text)
                case let .many(texts): try container.encode(texts)
                }
            }
        }
    }
    private enum CodingKeys: String, CodingKey { case views }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(views.map {
            Mount(id: $0.id, handle: .init(tree: tree, path: $0.path, name: $0.name),
                  input: $0.input.mapValues { $0.count == 1 ? .one($0[0]) : .many($0) },
                  form: $0.isDrawnHere ? "none" : "tree")
        }, forKey: .views)
    }
}

struct ProtocolMutationCall<Input: Encodable>: Encodable {
    var version: String
    var mutationID: String
    var input: Input
}

/// One event of a view stream.
public enum ProtocolViewEvent<Value: Decodable & Sendable>: Sendable {
    public struct Failure: Decodable, Sendable, Equatable {
        public var code: String
        public var message: String
        public var retryable: Bool
    }

    case answer(id: String, value: Value)
    /// The view can't be drawn now; the stream goes on, and answers it again once it can.
    case failed(id: String, Failure)
    /// Every view has answered.
    case ready
    /// The stream is over and the client asks again.
    case reload
    /// An event this client doesn't know.
    case other

    private struct Result: Decodable { var id: String; var error: Failure? }
    private struct Answer: Decodable { var value: Value }

    init(event: String?, data: Data) throws {
        switch event {
        case "result":
            let result = try JSONDecoder().decode(Result.self, from: data)
            if let failure = result.error { self = .failed(id: result.id, failure) }
            else { self = .answer(id: result.id, value: try JSONDecoder().decode(Answer.self, from: data).value) }
        case "ready": self = .ready
        case "reload": self = .reload
        default: self = .other
        }
    }
}

extension ProtocolViewEvent: Equatable where Value: Equatable {}
