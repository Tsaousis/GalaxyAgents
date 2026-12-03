import Foundation
#if os(macOS)
import IOKit.ps
import CoreGraphics
#elseif os(iOS)
import UIKit
#endif

public struct DeviceConditions: Sendable, Hashable {
    public var charging: Bool?
    public var battery: Double?
    public var ownerPresent: Bool

    public init(charging: Bool?, battery: Double?, ownerPresent: Bool) {
        self.charging = charging
        self.battery = battery
        self.ownerPresent = ownerPresent
    }

    public static let lowBattery = 0.2

    public var onBattery: Bool { charging == false }

    public var batteryLow: Bool {
        guard onBattery, let battery else { return false }
        return battery < Self.lowBattery
    }

    public func status(lendWhileActive: Bool, busy: Bool, onlyWhenCharging: Bool = false) -> DeviceStatus {
        let away = awayReason(lendWhileActive: lendWhileActive, onlyWhenCharging: onlyWhenCharging) != nil
        return DeviceStatus(state: away ? .away : (busy ? .busy : .idle), charging: charging, battery: battery)
    }

    public func awayReason(lendWhileActive: Bool, onlyWhenCharging: Bool = false) -> String? {
        if batteryLow { return "battery low" }
        if onlyWhenCharging && onBattery { return "on battery" }
        if ownerPresent && !lendWhileActive { return "owner active" }
        return nil
    }
}

public enum DeviceInfo {
    public static let presenceWindowSeconds: Double = 60

    @MainActor
    public static var kind: DeviceKind {
        #if os(macOS)
        return .mac
        #else
        return UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .iphone
        #endif
    }

    @MainActor
    public static var name: String {
        #if os(macOS)
        return Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        #else
        return modelName
        #endif
    }

    @MainActor
    public static var platform: String {
        #if os(macOS)
        return "macOS \(osVersion) · \(chipName)"
        #else
        return "\(UIDevice.current.systemName) \(osVersion) · \(modelName)"
        #endif
    }

    public static var cores: Int {
        ProcessInfo.processInfo.processorCount
    }

    public static var ramGb: Double {
        (Double(ProcessInfo.processInfo.physicalMemory) / 1_073_741_824).rounded(.up)
    }

    public static var osVersion: String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return v.patchVersion > 0 ? "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)" : "\(v.majorVersion).\(v.minorVersion)"
    }

    @MainActor
    public static func capabilities(modules: [WorkerModule]) -> Capabilities {
        let llm = modules.compactMap(\.llm).max { lhs, rhs in
            lhs.tier == rhs.tier ? lhs.tokPerSec < rhs.tokPerSec : lhs.tier == .small
        }
        let gpu = modules.compactMap(\.gpu).max { $0.score < $1.score }
        return Capabilities(kind: kind, name: name, platform: platform, cores: cores, ramGb: ramGb, llm: llm, gpu: gpu)
    }

    @MainActor
    public static func conditions() -> DeviceConditions {
        #if os(macOS)
        let power = macPower()
        let anyInput = CGEventType(rawValue: ~0)!
        let idleSeconds = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
        return DeviceConditions(charging: power.charging, battery: power.battery, ownerPresent: idleSeconds < presenceWindowSeconds)
        #else
        let device = UIDevice.current
        if !device.isBatteryMonitoringEnabled {
            device.isBatteryMonitoringEnabled = true
        }
        let charging: Bool?
        switch device.batteryState {
        case .charging, .full: charging = true
        case .unplugged: charging = false
        default: charging = nil
        }
        let level = device.batteryLevel
        let battery: Double? = level < 0 ? nil : (Double(level) * 100).rounded() / 100
        let present = UIApplication.shared.applicationState != .active
        return DeviceConditions(charging: charging, battery: battery, ownerPresent: present)
        #endif
    }

    @MainActor
    static func keepAwake(_ on: Bool) {
        #if os(iOS)
        if UIApplication.shared.isIdleTimerDisabled != on {
            UIApplication.shared.isIdleTimerDisabled = on
        }
        #endif
    }

    #if os(macOS)
    static var chipName: String {
        var size = 0
        guard sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0) == 0, size > 0 else { return "Mac" }
        var buffer = [CChar](repeating: 0, count: size)
        guard sysctlbyname("machdep.cpu.brand_string", &buffer, &size, nil, 0) == 0 else { return "Mac" }
        let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        return String(decoding: bytes, as: UTF8.self)
    }

    static func macPower() -> (charging: Bool?, battery: Double?) {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef] else {
            return (nil, nil)
        }
        for source in list {
            guard let description = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any] else { continue }
            guard description[kIOPSTypeKey] as? String == kIOPSInternalBatteryType else { continue }
            let charging = (description[kIOPSPowerSourceStateKey] as? String) == kIOPSACPowerValue
            var battery: Double?
            if let current = description[kIOPSCurrentCapacityKey] as? Int, let maximum = description[kIOPSMaxCapacityKey] as? Int, maximum > 0 {
                battery = (Double(current) / Double(maximum) * 100).rounded() / 100
            }
            return (charging, battery)
        }
        return (nil, nil)
    }
    #endif

    #if os(iOS)
    static var modelIdentifier: String {
        var info = utsname()
        uname(&info)
        let machine = withUnsafeBytes(of: &info.machine) { raw in
            String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
        }
        if machine == "arm64" || machine == "x86_64" {
            return ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? machine
        }
        return machine
    }

    @MainActor
    static var modelName: String {
        let identifier = modelIdentifier
        if let known = modelNames[identifier] { return known }
        return UIDevice.current.model
    }

    static let modelNames: [String: String] = [
        "iPhone13,1": "iPhone 12 mini", "iPhone13,2": "iPhone 12", "iPhone13,3": "iPhone 12 Pro", "iPhone13,4": "iPhone 12 Pro Max",
        "iPhone14,4": "iPhone 13 mini", "iPhone14,5": "iPhone 13", "iPhone14,2": "iPhone 13 Pro", "iPhone14,3": "iPhone 13 Pro Max",
        "iPhone14,6": "iPhone SE", "iPhone14,7": "iPhone 14", "iPhone14,8": "iPhone 14 Plus",
        "iPhone15,2": "iPhone 14 Pro", "iPhone15,3": "iPhone 14 Pro Max",
        "iPhone15,4": "iPhone 15", "iPhone15,5": "iPhone 15 Plus", "iPhone16,1": "iPhone 15 Pro", "iPhone16,2": "iPhone 15 Pro Max",
        "iPhone17,3": "iPhone 16", "iPhone17,4": "iPhone 16 Plus", "iPhone17,1": "iPhone 16 Pro", "iPhone17,2": "iPhone 16 Pro Max",
        "iPhone17,5": "iPhone 16e",
        "iPhone18,3": "iPhone 17", "iPhone18,1": "iPhone 17 Pro", "iPhone18,2": "iPhone 17 Pro Max", "iPhone18,4": "iPhone Air",
        "iPad13,4": "iPad Pro 11-inch (M1)", "iPad13,5": "iPad Pro 11-inch (M1)", "iPad13,6": "iPad Pro 11-inch (M1)", "iPad13,7": "iPad Pro 11-inch (M1)",
        "iPad13,8": "iPad Pro 12.9-inch (M1)", "iPad13,9": "iPad Pro 12.9-inch (M1)", "iPad13,10": "iPad Pro 12.9-inch (M1)", "iPad13,11": "iPad Pro 12.9-inch (M1)",
        "iPad14,3": "iPad Pro 11-inch (M2)", "iPad14,4": "iPad Pro 11-inch (M2)", "iPad14,5": "iPad Pro 12.9-inch (M2)", "iPad14,6": "iPad Pro 12.9-inch (M2)",
        "iPad16,3": "iPad Pro 11-inch (M4)", "iPad16,4": "iPad Pro 11-inch (M4)", "iPad16,5": "iPad Pro 13-inch (M4)", "iPad16,6": "iPad Pro 13-inch (M4)",
        "iPad13,16": "iPad Air (M1)", "iPad13,17": "iPad Air (M1)",
        "iPad14,8": "iPad Air 11-inch (M2)", "iPad14,9": "iPad Air 11-inch (M2)", "iPad14,10": "iPad Air 13-inch (M2)", "iPad14,11": "iPad Air 13-inch (M2)",
        "iPad15,3": "iPad Air 11-inch (M3)", "iPad15,4": "iPad Air 11-inch (M3)", "iPad15,5": "iPad Air 13-inch (M3)", "iPad15,6": "iPad Air 13-inch (M3)",
        "iPad14,1": "iPad mini (6th generation)", "iPad14,2": "iPad mini (6th generation)",
        "iPad16,1": "iPad mini (A17 Pro)", "iPad16,2": "iPad mini (A17 Pro)",
        "iPad13,18": "iPad (10th generation)", "iPad13,19": "iPad (10th generation)",
        "iPad15,7": "iPad (A16)", "iPad15,8": "iPad (A16)",
    ]
    #endif
}

public enum Handle {
    static let adjectives = [
        "Amber", "Arctic", "Boreal", "Calm", "Cobalt", "Polar", "Frost", "Silver", "Quiet", "Northern",
        "Silent", "Lunar", "Hollow", "Bright", "Swift", "Gentle", "Distant", "Pale", "Wild", "Velvet",
    ]
    static let nouns = [
        "Lynx", "Fox", "Owl", "Hare", "Seal", "Wolf", "Raven", "Tern", "Elk", "Puffin",
        "Orca", "Moose", "Marten", "Stoat", "Comet", "Pine", "Fjord", "Glacier", "Lantern", "Harbor",
    ]

    public static func generate() -> String {
        "\(adjectives.randomElement()!) \(nouns.randomElement()!)"
    }
}
