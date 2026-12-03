#if os(macOS)
import SwiftUI
import AppKit

struct StageKeys: NSViewRepresentable {
    let model: AppModel
    var askFocused: FocusState<Bool>.Binding

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        context.coordinator.install(model: model, askFocused: askFocused)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.askFocused = askFocused
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.uninstall()
    }

    @MainActor
    final class Coordinator {
        var monitor: Any?
        var askFocused: FocusState<Bool>.Binding?
        var cursorTimer: Timer?

        func install(model: AppModel, askFocused: FocusState<Bool>.Binding) {
            self.askFocused = askFocused
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self else { return event }
                return self.handle(event, model: model)
            }
            cursorTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
                MainActor.assumeIsolated { CursorHider.check() }
            }
        }

        func uninstall() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            cursorTimer?.invalidate()
        }

        private func handle(_ event: NSEvent, model: AppModel) -> NSEvent? {
            let editing = NSApp.keyWindow?.firstResponder is NSTextView
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if event.keyCode == 53 {
                if model.showDetail { model.showDetail = false; return nil }
                if model.showJoin { model.showJoin = false; return nil }
                if model.showPacks { model.showPacks = false; return nil }
                if editing {
                    askFocused?.wrappedValue = false
                    model.askDraft = ""
                    NSApp.keyWindow?.makeFirstResponder(nil)
                    return nil
                }
                model.dismissTask()
                return nil
            }
            guard !editing, flags.subtracting([.shift, .function, .numericPad]).isEmpty else { return event }
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "j":
                model.showDetail = false
                model.showJoin.toggle()
                return nil
            case "/":
                model.showJoin = false
                model.showDetail = false
                askFocused?.wrappedValue = true
                return nil
            case "r":
                model.recallStagePrompt()
                askFocused?.wrappedValue = true
                return nil
            case "d", " ":
                guard model.stageTask?.state == .done else { return event }
                model.toggleDetail()
                return nil
            case "c":
                guard model.stageTask == nil else { return event }
                model.showPacks.toggle()
                return nil
            case "[":
                model.stepTask(1)
                return nil
            case "]":
                model.stepTask(-1)
                return nil
            case "l":
                model.toggleLending()
                return nil
            default:
                return event
            }
        }
    }
}

@MainActor
enum CursorHider {
    private static var hiddenForIdle = false

    static func check() {
        guard let window = NSApp.keyWindow, window.styleMask.contains(.fullScreen) else {
            hiddenForIdle = false
            return
        }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .mouseMoved)
        if idle > 2.5 {
            if !hiddenForIdle {
                NSCursor.setHiddenUntilMouseMoves(true)
                hiddenForIdle = true
            }
        } else {
            hiddenForIdle = false
        }
    }
}
#endif
