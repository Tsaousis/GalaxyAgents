import SwiftUI
import CoreGraphics

enum Ink {
    static let primary = Color(red: 0.957, green: 0.973, blue: 1.0)
    static let secondary = primary.opacity(0.78)
    static let tertiary = primary.opacity(0.6)
    static let faint = primary.opacity(0.4)
    static let hairline = primary.opacity(0.26)
    static let verified = Color(red: 0.49, green: 0.945, blue: 0.796)
    static let pale = Color(red: 0.788, green: 1.0, blue: 0.941)
    static let warm = Color(red: 1.0, green: 0.906, blue: 0.651)
    static let alarm = Color(red: 1.0, green: 0.56, blue: 0.5)
    static let navy = Color(red: 0.02, green: 0.039, blue: 0.141)
    static let cobalt = Color(red: 0.122, green: 0.247, blue: 0.722)
}

struct TypeScale: Equatable {
    var unit: CGFloat

    static func forSize(_ size: CGSize, compact: Bool) -> TypeScale {
        if compact { return TypeScale(unit: 1) }
        let portrait = size.height > size.width
        let raw = portrait ? min(size.width / 1000, size.height / 1400) : min(size.width / 1440, size.height / 900)
        return TypeScale(unit: min(max(raw, 0.82), 2.2))
    }

    func pt(_ value: CGFloat) -> CGFloat { (value * unit).rounded() }

    func sans(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: pt(size), weight: weight, design: .default)
    }

    func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: pt(size), weight: weight, design: .monospaced).monospacedDigit()
    }

    func wordmark(_ size: CGFloat) -> Font {
        .system(size: pt(size), weight: .heavy).width(.expanded).italic()
    }
}

private struct TypeScaleKey: EnvironmentKey {
    static let defaultValue = TypeScale(unit: 1)
}

extension EnvironmentValues {
    var typeScale: TypeScale {
        get { self[TypeScaleKey.self] }
        set { self[TypeScaleKey.self] = newValue }
    }
}

struct Wordmark: View {
    var size: CGFloat = 24
    @Environment(\.typeScale) private var scale

    var body: some View {
        Text(Brand.name)
            .font(scale.wordmark(size))
            .italic()
            .tracking(scale.pt(size) * 0.01)
            .foregroundStyle(Ink.primary)
            .lineLimit(1)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
    }
}

enum Stipple {
    static let side = 256
    static let levels = 20

    static func threshold(_ x: Int, _ y: Int) -> Double {
        let inner = 0.06711056 * Double(x) + 0.00583715 * Double(y)
        let value = 52.9829189 * (inner - inner.rounded(.down))
        return value - value.rounded(.down)
    }

    static let tiles: [CGImage] = (0...levels).compactMap { level in
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let cut = Double(level) / Double(levels)
        for y in 0..<side {
            for x in 0..<side where level == levels || threshold(x, y) < cut {
                let index = (y * side + x) * 4
                pixels[index] = 5
                pixels[index + 1] = 10
                pixels[index + 2] = 36
                pixels[index + 3] = 255
            }
        }
        guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
        return CGImage(
            width: side,
            height: side,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: side * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        )
    }

    static func shading(density: Double, dot: CGFloat) -> GraphicsContext.Shading? {
        guard tiles.count == levels + 1 else { return nil }
        let level = min(levels, max(0, Int((density * Double(levels)).rounded())))
        guard level > 0 else { return nil }
        return .tiledImage(Image(decorative: tiles[level], scale: 1).interpolation(.none), scale: dot)
    }

    static func dot(unit: CGFloat, pixel: CGFloat) -> CGFloat {
        max(2, (1.5 * unit * pixel).rounded()) / pixel
    }

    static func fill(_ context: GraphicsContext, rect: CGRect, density: Double, feather: CGFloat, dot: CGFloat) {
        let bands = 7
        let step = feather / CGFloat(bands)
        var outer = rect
        for band in 0..<bands {
            let inner = outer.insetBy(dx: step, dy: step)
            guard inner.width > 0, inner.height > 0 else { break }
            let t = (Double(band) + 0.5) / Double(bands)
            if let shading = shading(density: density * t * t * (3 - 2 * t), dot: dot) {
                var ring = Path()
                ring.addRect(outer)
                ring.addRect(inner)
                context.fill(ring, with: shading, style: FillStyle(eoFill: true))
            }
            outer = inner
        }
        if let shading = shading(density: density, dot: dot) {
            context.fill(Path(outer), with: shading)
        }
    }
}

struct StippleField: View {
    var density: Double = 0.5
    var feather: CGFloat = 40
    @Environment(\.displayScale) private var displayScale
    @Environment(\.typeScale) private var scale

    var body: some View {
        let dot = Stipple.dot(unit: scale.unit, pixel: max(1, displayScale))
        Canvas(rendersAsynchronously: false) { context, size in
            Stipple.fill(context, rect: CGRect(origin: .zero, size: size), density: density, feather: feather * scale.unit, dot: dot)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

extension View {
    func inked(_ width: CGFloat = 1) -> some View {
        let edge = Ink.navy.opacity(0.8)
        return shadow(color: edge, radius: 0, x: width, y: 0)
            .shadow(color: edge, radius: 0, x: -width, y: 0)
            .shadow(color: edge, radius: 0, x: 0, y: width)
            .shadow(color: edge, radius: 0, x: 0, y: -width)
    }

    func stippled(_ density: Double, reach: CGFloat = 44, feather: CGFloat = 44) -> some View {
        background {
            StippleField(density: density, feather: feather)
                .padding(-reach)
        }
    }
}

struct CountingNumber: View, Animatable {
    var value: Double

    var animatableData: Double {
        get { value }
        set { value = newValue }
    }

    var body: some View {
        Text(Credits.grouped(Int(value.rounded())))
            .monospacedDigit()
    }
}

enum Motion {
    static let settle = Animation.spring(duration: 1.1, bounce: 0)
    static let drift = Animation.easeOut(duration: 1.4)
    static let quick = Animation.easeOut(duration: 0.45)
    static let clear = Animation.easeOut(duration: 0.7)
    static let count = Animation.timingCurve(0.12, 0.8, 0.22, 1, duration: 1.8)

    static let arrive = AnyTransition.asymmetric(
        insertion: .opacity.combined(with: .offset(y: 8)),
        removal: .opacity
    )
}

struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.5 : 1)
            .animation(Motion.quick, value: configuration.isPressed)
    }
}

extension View {
    func quietHover() -> some View { modifier(QuietHover()) }
}

private struct QuietHover: ViewModifier {
    @State private var hovering = false

    func body(content: Content) -> some View {
        content
            .opacity(hovering ? 1 : 0.82)
            .onHover { hovering = $0 }
            .animation(Motion.quick, value: hovering)
    }
}
