import Foundation
import NightshiftCore

enum Cash {
    static func dollars(_ micros: Micros, decimals: Int? = nil) -> String {
        let places = decimals ?? (abs(micros) >= 100_000_000 ? 2 : 4)
        let value = Double(micros) / 1_000_000
        let sign = value < 0 ? "−" : ""
        return sign + "$" + String(format: "%.\(places)f", abs(value))
    }

    static func compact(_ micros: Micros) -> String {
        if abs(micros) >= 10_000_000 { return dollars(micros, decimals: 2) }
        if abs(micros) >= 1_000_000 { return dollars(micros, decimals: 3) }
        return dollars(micros, decimals: 4)
    }

    static func signedGain(_ micros: Micros) -> String {
        "+" + dollars(micros, decimals: 4)
    }

    static let frontierLabel = "same tokens at Claude Opus list price"

    static func ratio(_ numerator: Micros, over denominator: Micros) -> String? {
        guard denominator > 0, numerator > 0 else { return nil }
        let r = Double(numerator) / Double(denominator)
        guard r >= 2 else { return nil }
        if r >= 100 { return String(format: "%.0f×", r) }
        if r >= 10 { return String(format: "%.0f×", r) }
        return String(format: "%.1f×", r)
    }
}

enum Credits {
    static let perMicro = 1
    static let rateLine = "\(whole(1_000_000)) credits = $1"

    static func count(_ micros: Micros) -> Int { micros * perMicro }

    static func grouped(_ value: Int) -> String {
        let digits = String(value.magnitude)
        var result = ""
        for (index, character) in digits.enumerated() {
            if index > 0, (digits.count - index) % 3 == 0 { result.append(",") }
            result.append(character)
        }
        return value < 0 ? "−" + result : result
    }

    static func whole(_ micros: Micros) -> String { grouped(count(micros)) }

    static func amount(_ micros: Micros) -> String { whole(micros) + " credits" }

    static func gain(_ micros: Micros) -> String { "+" + whole(micros) + " credits" }
}

enum Clock {
    static var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    static func seconds(_ ms: Double) -> String {
        let s = max(0, ms / 1000)
        if s < 10 { return String(format: "%.1f s", s) }
        if s < 120 { return String(format: "%.0f s", s) }
        let m = Int(s) / 60
        return "\(m) min \(Int(s) % 60) s"
    }
}

enum Brand {
    static let name: String = {
        let info = Bundle.main.infoDictionary ?? [:]
        for key in ["CFBundleDisplayName", "CFBundleName"] {
            if let value = info[key] as? String, !value.isEmpty, !value.hasPrefix("$(") { return value }
        }
        return ProcessInfo.processInfo.processName
    }()
}

enum Words {
    static func readable(_ text: String, devices: [DeviceView]) -> String {
        var result = text
        for device in devices where device.id.count >= 5 && result.contains(device.id) {
            result = result.replacingOccurrences(of: device.id, with: device.caps.name)
        }
        return plain(result)
    }

    static func plain(_ text: String) -> String {
        guard text.range(of: "evidence", options: .caseInsensitive) != nil else { return text }
        return text
            .replacingOccurrences(of: "Evidence", with: "Sources")
            .replacingOccurrences(of: "evidence", with: "sources", options: .caseInsensitive)
    }
}

enum Pool {
    static func people(_ devices: [DeviceView]) -> [DeviceView] {
        devices.filter { $0.online && $0.caps.kind != .cloud }
    }

    static func onlineLine(_ devices: [DeviceView]) -> String {
        let online = devices.filter(\.online).count
        return "\(online) \(online == 1 ? "device" : "devices") online"
    }

    static func guaranteedLine(_ devices: [DeviceView]) -> String? {
        let clouds = devices.filter { $0.online && $0.caps.kind == .cloud }
        guard let first = clouds.first else { return nil }
        let name = clouds.count == 1 ? first.caps.name : "\(clouds.count) cloud GPUs"
        let busy = clouds.contains { $0.currentJobId != nil }
        return busy ? "\(name) working" : "\(name) standing by"
    }
}

enum Names {
    static func kindWord(_ kind: DeviceKind, count: Int) -> String {
        switch kind {
        case .mac: return count == 1 ? "Mac" : "Macs"
        case .iphone: return count == 1 ? "iPhone" : "iPhones"
        case .ipad: return count == 1 ? "iPad" : "iPads"
        case .web: return count == 1 ? "browser" : "browsers"
        case .cloud: return count == 1 ? "cloud GPU" : "cloud GPUs"
        }
    }

    static func host(of urlString: String) -> String {
        guard let host = URL(string: urlString)?.host() else { return urlString }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}
