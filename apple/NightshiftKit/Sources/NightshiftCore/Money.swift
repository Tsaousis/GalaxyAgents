import Foundation

public enum Money {
    public static func format(_ micros: Micros, minDecimals: Int = 2, maxDecimals: Int = 4) -> String {
        let magnitude = micros.magnitude
        let decimals = magnitude > 0 && magnitude < 100 ? 6 : min(max(maxDecimals, minDecimals), 6)
        let step = UInt(pow(10.0, Double(6 - decimals)))
        let scaled = (magnitude + step / 2) / step
        let unit = UInt(pow(10.0, Double(decimals)))
        let whole = scaled / unit
        var fraction = String(scaled % unit)
        fraction = String(repeating: "0", count: decimals - fraction.count) + fraction
        while fraction.count > minDecimals, fraction.hasSuffix("0") {
            fraction.removeLast()
        }
        let sign = micros < 0 && scaled > 0 ? "-" : ""
        let body = fraction.isEmpty ? grouped(whole) : "\(grouped(whole)).\(fraction)"
        return "\(sign)$\(body)"
    }

    public static func signed(_ micros: Micros, minDecimals: Int = 2, maxDecimals: Int = 4) -> String {
        micros > 0 ? "+" + format(micros, minDecimals: minDecimals, maxDecimals: maxDecimals) : format(micros, minDecimals: minDecimals, maxDecimals: maxDecimals)
    }

    public static func dollars(_ micros: Micros) -> Double {
        Double(micros) / 1_000_000
    }

    public static func micros(cents: Int) -> Micros {
        cents * 10_000
    }

    private static func grouped(_ value: UInt) -> String {
        let digits = String(value)
        guard digits.count > 3 else { return digits }
        var result = ""
        for (index, character) in digits.enumerated() {
            if index > 0, (digits.count - index) % 3 == 0 {
                result.append(",")
            }
            result.append(character)
        }
        return result
    }
}
