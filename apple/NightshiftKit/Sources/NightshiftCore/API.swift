import Foundation

public struct NightshiftError: LocalizedError, Sendable {
    public var status: Int
    public var message: String

    public init(status: Int, message: String) {
        self.status = status
        self.message = message
    }

    public var errorDescription: String? { message }
}

public struct NightshiftAPI: Sendable {
    public let serverURL: URL

    public init(serverURL: URL) {
        self.serverURL = serverURL
    }

    public func submitTask(_ prompt: String) async throws -> String {
        struct Body: Encodable { let prompt: String }
        struct Reply: Decodable { let taskId: String }
        let reply: Reply = try await request("POST", "api/tasks", body: Body(prompt: prompt))
        return reply.taskId
    }

    public func task(_ id: String) async throws -> TaskView {
        try await request("GET", "api/tasks/\(id)")
    }

    public func state() async throws -> Snapshot {
        try await request("GET", "api/state")
    }

    public func creditPacks() async throws -> [CreditPack] {
        struct Reply: Decodable { let packs: [CreditPack] }
        let reply: Reply = try await request("GET", "api/billing/packs")
        return reply.packs
    }

    public func checkoutURL(packId: String) async throws -> URL {
        struct Body: Encodable { let packId: String }
        struct Reply: Decodable { let url: String }
        let reply: Reply = try await request("POST", "api/billing/checkout", body: Body(packId: packId))
        guard let url = URL(string: reply.url) else {
            throw NightshiftError(status: 0, message: "invalid checkout url")
        }
        return url
    }

    public func requestPayout(deviceId: String) async throws {
        struct Body: Encodable { let deviceId: String }
        let _: JSONValue = try await request("POST", "api/billing/payout", body: Body(deviceId: deviceId))
    }

    public func devTopup(micros: Micros) async throws {
        struct Body: Encodable { let micros: Micros }
        let _: JSONValue = try await request("POST", "api/billing/dev-topup", body: Body(micros: micros))
    }

    func request<R: Decodable>(_ method: String, _ path: String) async throws -> R {
        try await send(method, path, body: Optional<Data>.none)
    }

    func request<B: Encodable, R: Decodable>(_ method: String, _ path: String, body: B) async throws -> R {
        try await send(method, path, body: try JSONEncoder().encode(body))
    }

    private func send<R: Decodable>(_ method: String, _ path: String, body: Data?) async throws -> R {
        var request = URLRequest(url: serverURL.appendingPathComponent(path))
        request.httpMethod = method
        request.timeoutInterval = 30
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let data = try await HTTP.perform(request)
        if data.isEmpty, let empty = JSONValue.null as? R {
            return empty
        }
        do {
            return try JSONDecoder().decode(R.self, from: data)
        } catch {
            throw NightshiftError(status: 200, message: "unexpected reply from \(path): \(error.localizedDescription)")
        }
    }
}

enum HTTP {
    static func perform(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw NightshiftError(status: 0, message: "no HTTP response")
        }
        guard (200..<300).contains(http.statusCode) else {
            throw NightshiftError(status: http.statusCode, message: serverMessage(data, status: http.statusCode))
        }
        return data
    }

    static func serverMessage(_ data: Data, status: Int) -> String {
        if let object = try? JSONDecoder().decode([String: JSONValue].self, from: data) {
            for key in ["error", "message", "detail"] {
                if case .string(let text)? = object[key], !text.isEmpty { return text }
            }
        }
        let text = String(decoding: data.prefix(300), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? "HTTP \(status)" : text
    }
}
