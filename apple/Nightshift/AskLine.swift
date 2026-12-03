import SwiftUI

struct AskLine: View {
    let model: AppModel
    var size: CGFloat = 22
    var focus: FocusState<Bool>.Binding
    @Environment(\.typeScale) private var scale

    var body: some View {
        VStack(alignment: .leading, spacing: scale.pt(10)) {
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(14)) {
                TextField("", text: Bindable(model).askDraft, prompt: Text("Ask the pool").foregroundStyle(Ink.secondary), axis: .vertical)
                    .lineLimit(1...4)
                    .textFieldStyle(.plain)
                    .font(scale.sans(size, .medium))
                    .foregroundStyle(Ink.primary)
                    .tint(Ink.primary)
                    .focused(focus)
                    .submitLabel(.send)
                    .onSubmit(send)
                    .disabled(model.submitting)
                Text(trailing)
                    .font(scale.mono(12))
                    .foregroundStyle(Ink.secondary)
                    .animation(Motion.quick, value: trailing)
            }
            Rectangle()
                .fill(focus.wrappedValue ? Ink.primary.opacity(0.8) : Ink.primary.opacity(0.5))
                .frame(height: max(1, scale.pt(1.5)))
                .animation(Motion.quick, value: focus.wrappedValue)
            if let error = model.submitError {
                Text(error)
                    .font(scale.sans(13))
                    .foregroundStyle(Ink.alarm.opacity(0.9))
                    .transition(.opacity)
            }
        }
    }

    private var trailing: String {
        if model.submitting { return "sending" }
        if model.askDraft.isEmpty { return "" }
        return "return"
    }

    private func send() {
        let prompt = model.askDraft
        Task {
            if await model.submit(prompt) {
                model.askDraft = ""
                focus.wrappedValue = false
            }
        }
    }
}
