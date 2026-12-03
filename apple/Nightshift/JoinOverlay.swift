import SwiftUI
import CoreImage
import CoreImage.CIFilterBuiltins

enum QRCode {
    static func image(for text: String) -> (CGImage, Int)? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let context = CIContext(options: [.useSoftwareRenderer: false])
        guard let cg = context.createCGImage(output, from: output.extent) else { return nil }
        return (cg, Int(output.extent.width))
    }
}

struct QRCodeView: View {
    let text: String
    let side: CGFloat

    var body: some View {
        if let (image, modules) = QRCode.image(for: text) {
            let quiet = side * 3 / CGFloat(modules + 6)
            Image(decorative: image, scale: 1)
                .interpolation(.none)
                .resizable()
                .frame(width: side - quiet * 2, height: side - quiet * 2)
                .padding(quiet)
                .background(Color.white)
                .accessibilityLabel("QR code for \(text)")
        }
    }
}

struct JoinOverlay: View {
    let model: AppModel
    @Environment(\.typeScale) private var scale

    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.height * 0.62, geo.size.width * 0.4)
            HStack(alignment: .center, spacing: scale.pt(64)) {
                if let url = model.joinURL {
                    QRCodeView(text: url, side: side)
                    VStack(alignment: .leading, spacing: scale.pt(22)) {
                        Text("Lend your phone to the pool")
                            .font(scale.sans(40, .semibold))
                            .tracking(-0.6)
                            .foregroundStyle(Ink.primary)
                            .fixedSize(horizontal: false, vertical: true)
                        Text("Point the camera here. The page joins the pool as it opens and your phone's GPU starts earning. No install, no account.")
                            .font(scale.sans(20))
                            .foregroundStyle(Ink.primary.opacity(0.9))
                            .lineSpacing(scale.pt(4))
                            .fixedSize(horizontal: false, vertical: true)
                        Text(url.replacingOccurrences(of: "https://", with: "").replacingOccurrences(of: "http://", with: ""))
                            .font(scale.mono(24, .medium))
                            .foregroundStyle(Ink.primary)
                            .textSelection(.enabled)
                            .padding(.top, scale.pt(8))
                        Text(onlineLine)
                            .font(scale.mono(14))
                            .foregroundStyle(Ink.tertiary)
                    }
                    .frame(maxWidth: scale.pt(520), alignment: .leading)
                    .inked()
                } else {
                    Text("Waiting for the coordinator to share its public address")
                        .font(scale.sans(20))
                        .foregroundStyle(Ink.secondary)
                }
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
    }

    private var onlineLine: String {
        let online = Pool.people(model.snapshot?.devices ?? []).count
        return "\(online) \(online == 1 ? "device" : "devices") in the pool right now"
    }
}
