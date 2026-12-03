import Foundation

public struct JobContext: Sendable {
    public let serverURL: URL
    public let leaseId: String
    public let progress: @Sendable (String) -> Void

    public init(serverURL: URL, leaseId: String, progress: @escaping @Sendable (String) -> Void) {
        self.serverURL = serverURL
        self.leaseId = leaseId
        self.progress = progress
    }
}

public struct JobOutput: Sendable {
    public var result: JSONValue
    public var metrics: JobMetrics

    public init(result: JSONValue, metrics: JobMetrics) {
        self.result = result
        self.metrics = metrics
    }
}

public protocol JobExecutor: Sendable {
    var kinds: Set<JobKind> { get }
    func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput
}

public struct WorkerModule: Sendable {
    public var executors: [any JobExecutor]
    public var gpu: GpuCaps?
    public var llm: LlmCaps?
    public var measureGpu: (@Sendable () async -> GpuCaps?)?
    public var measureLlm: (@Sendable () async -> LlmCaps?)?

    public init(
        executors: [any JobExecutor],
        gpu: GpuCaps? = nil,
        llm: LlmCaps? = nil,
        measureGpu: (@Sendable () async -> GpuCaps?)? = nil,
        measureLlm: (@Sendable () async -> LlmCaps?)? = nil
    ) {
        self.executors = executors
        self.gpu = gpu
        self.llm = llm
        self.measureGpu = measureGpu
        self.measureLlm = measureLlm
    }
}

public struct WebClient: Sendable {
    public let serverURL: URL
    public let leaseId: String

    public init(context: JobContext) {
        self.serverURL = context.serverURL
        self.leaseId = context.leaseId
    }

    public func search(_ query: String, limit: Int = 6) async throws -> [WebResult] {
        struct Body: Encodable { let query: String; let limit: Int }
        struct Reply: Decodable { let results: [WebResult] }
        let reply: Reply = try await post("k/search", Body(query: query, limit: limit))
        return reply.results
    }

    public func fetch(_ url: String, maxChars: Int = 12000) async throws -> WebPage {
        struct Body: Encodable { let url: String; let maxChars: Int }
        return try await post("k/fetch", Body(url: url, maxChars: maxChars))
    }

    private func post<B: Encodable, R: Decodable>(_ path: String, _ body: B) async throws -> R {
        var request = URLRequest(url: serverURL.appendingPathComponent(path))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(leaseId, forHTTPHeaderField: "X-Lease")
        request.httpBody = try JSONEncoder().encode(body)
        request.timeoutInterval = 30
        let data = try await HTTP.perform(request)
        return try JSONDecoder().decode(R.self, from: data)
    }
}
