import Foundation
import Testing
import os
@testable import Overstory

@Suite("Views", .serialized)
struct ViewStreamTests {
    @Test("A page's views are asked for without a version, and their answers decode")
    func follows() async throws {
        let client = client(status: 200, type: "text/event-stream", body: """
        : open

        event: result
        data: {"id":"a","outputHash":"sha256:0","value":["Hi"]}

        event: result
        data: {"id":"b","error":{"code":"not-found","message":"No view","retryable":false}}

        event: ready
        data: {"views":[]}

        event: reload
        data: {"reason":"access-changed"}


        """)
        var events: [ProtocolViewEvent<[String]>] = []
        let mounts = [ProtocolViewMount(id: "a", path: "/Home", name: "#1"), ProtocolViewMount(id: "b", path: "/Home", name: "Late", input: ["id": ["x"], "tag": ["y", "z"]], isDrawnHere: true)]
        for try await event in try await client.views(tree: "tr_one", views: mounts, as: [String].self) { events.append(event) }
        #expect(events == [.answer(id: "a", value: ["Hi"]), .failed(id: "b", .init(code: "not-found", message: "No view", retryable: false)), .ready, .reload])
        let sent = try #require(AnsweringURLProtocol.sent.withLock { $0 })
        #expect(sent.method == "QUERY" && sent.path == "/@@tr_one")
        let body = try JSONDecoder().decode(ProtocolReadValue.self, from: sent.body)
        #expect(body.fields?["views"]?.items?.first == .object([
            "id": .string("a"), "form": .string("tree"), "input": .object([:]),
            "handle": .object(["tree": .string("tr_one"), "path": .string("/Home"), "name": .string("#1")]),
        ]))
        #expect(body.fields?["views"]?.items?.last?.fields?["form"] == .string("none"))
        // As a query string's values: one as its text, several as a list.
        #expect(body.fields?["views"]?.items?.last?.fields?["input"] == .object(["id": .string("x"), "tag": .array([.string("y"), .string("z")])]))
    }

    @Test("A page's mutation posts to the page's address, and a refusal names its fields", arguments: [
        ("/Notes/Today.md", "/@@tr_one/Notes/Today"), ("/Notes/_index.md", "/@@tr_one/Notes"),
        ("/games/schema.beetle", "/@@tr_one/games"), ("/lib.beetle", "/@@tr_one/lib.beetle"),
    ])
    func refusals(source: String, path: String) async throws {
        let client = client(status: 422, type: "application/json", body: #"{"error":"invalid","message":"No","retryable":false,"details":{"fields":{"name":"Too short"}}}"#)
        let error = await #expect(throws: ProtocolHTTPError.self) {
            _ = try await client.invokeMutation(tree: "tr_one", source: source, name: "add", version: "sha256:" + String(repeating: "0", count: 64),
                                                mutationID: "m", input: ["name": "a"])
        }
        #expect(error?.code == "invalid" && error?.fields == ["name": "Too short"])
        #expect(AnsweringURLProtocol.sent.withLock { $0 }?.path == path)
    }

    @Test("A mutation that holds one fact is called by its name, percent-encoded")
    func factName() async throws {
        let client = client(status: 404, type: "application/json", body: #"{"error":"missing","message":"No","retryable":false}"#)
        _ = await #expect(throws: ProtocolHTTPError.self) {
            _ = try await client.invokeMutation(tree: "tr_one", source: "/a.beetle", name: "do:12:9", version: "sha256:" + String(repeating: "0", count: 64),
                                                mutationID: "m", input: ["_": "a"])
        }
        #expect(AnsweringURLProtocol.sent.withLock { $0 }?.query == "mutation=do%3A12%3A9")
    }

    private func client(status: Int, type: String, body: String) -> ProtocolClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AnsweringURLProtocol.self]
        AnsweringURLProtocol.answer.withLock { $0 = (status, type, Data(body.utf8)) }
        return ProtocolClient(origin: URL(string: "https://host.test")!, session: URLSession(configuration: configuration))
    }
}

/// Answers every request the same way and keeps what the last one sent.
private final class AnsweringURLProtocol: URLProtocol, @unchecked Sendable {
    struct Sent: Sendable { var method: String; var path: String; var query: String?; var body: Data }
    static let answer = OSAllocatedUnfairLock(initialState: (status: 200, type: "", body: Data()))
    static let sent = OSAllocatedUnfairLock<Sent?>(initialState: nil)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 { body.append(contentsOf: buffer[..<count]) }
            stream.close()
        }
        let sent = Sent(method: request.httpMethod ?? "", path: request.url!.path(), query: request.url?.query(percentEncoded: true), body: request.httpBody ?? body)
        Self.sent.withLock { $0 = sent }
        let answer = Self.answer.withLock { $0 }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": answer.type])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: answer.body)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
