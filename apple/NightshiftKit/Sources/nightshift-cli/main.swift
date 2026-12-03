import Foundation
import NightshiftCore
import NightshiftGPU
import NightshiftLLM

struct Options: Sendable {
    var server = URL(string: "http://localhost:8787")!
    var name: String?
    var gpu = true
    var llm = true
    var echo = false
    var pool = false
    var submit: String?
    var packs = false
    var onlyWhenIdle = false

    static let usage = """
    usage: nightshift-cli [--server URL] [--name NAME] [--no-gpu] [--no-llm] [--echo] [--pool]
      --server URL   coordinator base URL (default http://localhost:8787)
      --name NAME    owner name; also keeps a separate device identity per name
      --no-gpu       do not load the Metal kernel runner
      --no-llm       do not load the on-device language model
      --echo         add built-in test runners (echo gpu, proxy-backed read/research)
      --pool         also print pool-wide dashboard events
      --submit TEXT  submit a task with this prompt once connected
      --packs        print the credit packs offered by the coordinator
      --only-when-idle  report away while someone uses this Mac (HID input in the last 60 s)
    """

    static func parse(_ arguments: [String]) -> Options {
        var options = Options()
        var rest = arguments.dropFirst()
        while let argument = rest.popFirst() {
            switch argument {
            case "--server":
                guard let value = rest.popFirst(), let url = URL(string: value), url.scheme != nil else { fail("--server needs a URL") }
                options.server = url
            case "--name":
                guard let value = rest.popFirst(), !value.isEmpty else { fail("--name needs a value") }
                options.name = value
            case "--no-gpu": options.gpu = false
            case "--no-llm": options.llm = false
            case "--echo": options.echo = true
            case "--pool": options.pool = true
            case "--packs": options.packs = true
            case "--only-when-idle": options.onlyWhenIdle = true
            case "--submit":
                guard let value = rest.popFirst() else { fail("--submit needs a prompt") }
                options.submit = value
            case "-h", "--help":
                print(usage)
                exit(0)
            default:
                fail("unknown argument \(argument)")
            }
        }
        return options
    }

    static func fail(_ message: String) -> Never {
        FileHandle.standardError.write(Data("\(message)\n\(usage)\n".utf8))
        exit(2)
    }
}

func stamp() -> String {
    let formatter = DateFormatter()
    formatter.dateFormat = "HH:mm:ss"
    return formatter.string(from: Date())
}

func say(_ text: String) {
    print("\(stamp())  \(text)")
}

func describe(_ status: DeviceStatus) -> String {
    var parts = [status.state.rawValue]
    if let charging = status.charging { parts.append(charging ? "on power" : "on battery") }
    if let battery = status.battery { parts.append("\(Int((battery * 100).rounded()))%") }
    return parts.joined(separator: " · ")
}

func describe(_ event: DashEvent) -> String {
    var parts = [event.type]
    if let deviceId = event.deviceId { parts.append("device \(deviceId.prefix(8))") }
    if let jobId = event.jobId { parts.append("job \(jobId.prefix(8))") }
    if let taskId = event.taskId { parts.append("task \(taskId.prefix(8))") }
    if let amount = event.amountMicros { parts.append(Money.signed(amount)) }
    if let detail = event.detail, !detail.isEmpty { parts.append(detail) }
    if let text = event.text, !text.isEmpty { parts.append(text) }
    return parts.joined(separator: " · ")
}

setvbuf(stdout, nil, _IOLBF, 0)
let options = Options.parse(CommandLine.arguments)

let defaults: UserDefaults = {
    guard let name = options.name else { return .standard }
    let slug = name.lowercased().map { $0.isLetter || $0.isNumber ? $0 : "-" }
    return UserDefaults(suiteName: "nightshift-cli." + String(slug)) ?? .standard
}()

let store = NightshiftStore(defaultServerURL: options.server, defaults: defaults) {
    var modules: [WorkerModule] = []
    if options.gpu {
        say("loading gpu runner")
        if let module = await makeGPUWorker() {
            modules.append(module)
            say("gpu runner ready · \(module.gpu.map { "\($0.name) · score \($0.score)" } ?? "no caps")")
        } else {
            say("gpu runner unavailable")
        }
    }
    if options.llm {
        say("loading language model")
        if let module = await makeLLMWorker(progress: { note in say("llm · \(note)") }) {
            modules.append(module)
            say("llm runner ready · \(module.llm.map { "\($0.model) · \($0.tier.rawValue) · \(Int($0.tokPerSec)) tok/s" } ?? "no caps")")
        } else {
            say("llm runner unavailable")
        }
    }
    if options.echo {
        let gpu = modules.contains { $0.gpu != nil } ? nil : GpuCaps(name: "echo", score: 1)
        let llm = modules.contains { $0.llm != nil } ? nil : LlmCaps(model: "echo", tier: .medium, tokPerSec: 1)
        modules.append(WorkerModule(executors: [EchoGPUExecutor(), EchoReadExecutor()], gpu: gpu, llm: llm))
        say("echo runners added")
    }
    return modules
}

store.serverURL = options.server
if let name = options.name { store.ownerName = name }
store.lendWhileActive = !options.onlyWhenIdle
store.setLending(true)
say("nightshift-cli · \(options.server.absoluteString) · owner \(store.owner) · device \(store.deviceId.prefix(8))")
var lastConnected = false
var everConnected = false
var lastDash: Bool?
var sawSnapshot = false

store.onWorkerEvent = { event in
    switch event {
    case .connected(let deviceId, let earned):
        say("\(everConnected ? "reconnected" : "connected") · device \(deviceId.prefix(8)) · earned \(Money.format(earned))")
        lastConnected = true
        everConnected = true
    case .disconnected(let reason):
        if lastConnected { say("disconnected · \(reason) · reconnecting") }
        lastConnected = false
    case .status(let status):
        say("status · \(describe(status))")
    case .assigned(let job):
        say("assigned · \(job.kind.rawValue) · \(job.title) · lease \(job.leaseId)")
    case .progress(_, let note):
        say("  \(note)")
    case .finished(_, let title, let ok, let error, let ms):
        say(ok ? "submitted · \(title) · \(Int(ms)) ms" : "failed · \(title) · \(error ?? "error")")
    case .cancelled(_, let title, let reason):
        say("cancelled · \(title) · \(reason)")
    case .declined(_, let title, let reason):
        say("declined · \(title) · \(reason)")
    case .settled(let settlement, let title):
        if settlement.accepted {
            say("verified · \(title ?? settlement.leaseId) · \(Money.signed(settlement.paidMicros)) · earned \(Money.format(settlement.earnedMicros))")
        } else {
            say("rejected · \(title ?? settlement.leaseId) · \(settlement.detail)")
        }
    }
}

store.onDashUpdate = { update in
    switch update {
    case .connected(let value):
        if value || lastDash == true { say(value ? "dashboard stream connected" : "dashboard stream lost · reconnecting") }
        lastDash = value
    case .event(let event):
        if options.pool { say("pool · \(describe(event))") }
    case .snapshot(let state):
        if !sawSnapshot {
            sawSnapshot = true
            say("pool · \(state.devices.filter(\.online).count) online of \(state.devices.count) devices · \(state.tasks.count) tasks · wallet \(Money.format(state.wallet.balanceMicros)) · paid out \(Money.format(state.totals.paidToProvidersMicros))")
        }
    }
}

store.start()

if options.packs {
    do {
        for pack in try await store.creditPacks() {
            say("pack · \(pack.id) · \(pack.name) · \(Money.format(Money.micros(cents: pack.priceCents))) for \(Money.format(pack.creditMicros)) credit")
        }
    } catch {
        say("packs failed · \(error.localizedDescription)")
    }
}

if let prompt = options.submit {
    do {
        say("submitted task · \(try await store.submitTask(prompt))")
    } catch {
        say("submit failed · \(error.localizedDescription)")
    }
}

var lastPreparing: String?
var lastCaps: Capabilities?

while true {
    let worker = store.worker
    if worker.preparing != lastPreparing {
        lastPreparing = worker.preparing
        if let preparing = worker.preparing { say("preparing · \(preparing)") }
    }
    if let caps = worker.caps, caps != lastCaps {
        lastCaps = caps
        let gpu = caps.gpu.map { "\($0.name) \($0.score)" } ?? "none"
        let llm = caps.llm.map { "\($0.model) \($0.tier.rawValue)" } ?? "none"
        say("caps · \(caps.kind.rawValue) · \(caps.name) · \(caps.platform) · \(caps.cores) cores · \(Int(caps.ramGb)) GB · gpu \(gpu) · llm \(llm)")
    }
    try await Task.sleep(for: .milliseconds(200))
}
