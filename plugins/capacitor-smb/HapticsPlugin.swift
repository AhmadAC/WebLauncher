import Foundation
import Capacitor
import UIKit

// Native haptics (Taptic Engine) for WebLauncher and the apps it runs.
// Method names and options match @capacitor/haptics: impact({style}), notification({type}), selection().
@objc(HapticsPlugin)
public class HapticsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "HapticsPlugin"
    public let jsName = "Haptics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "impact", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notification", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "selection", returnType: CAPPluginReturnPromise)
    ]

    private var impactGenerators: [String: UIImpactFeedbackGenerator] = [:]
    private var notificationGenerator: UINotificationFeedbackGenerator?
    private var selectionGenerator: UISelectionFeedbackGenerator?

    @objc func impact(_ call: CAPPluginCall) {
        let name = (call.getString("style") ?? "MEDIUM").uppercased()
        DispatchQueue.main.async {
            let style: UIImpactFeedbackGenerator.FeedbackStyle
            switch name {
            case "LIGHT": style = .light
            case "HEAVY": style = .heavy
            case "SOFT": style = .soft
            case "RIGID": style = .rigid
            default: style = .medium
            }
            let generator = self.impactGenerators[name] ?? UIImpactFeedbackGenerator(style: style)
            self.impactGenerators[name] = generator
            generator.impactOccurred()
            generator.prepare()
            call.resolve()
        }
    }

    @objc func notification(_ call: CAPPluginCall) {
        let name = (call.getString("type") ?? "SUCCESS").uppercased()
        DispatchQueue.main.async {
            let type: UINotificationFeedbackGenerator.FeedbackType
            switch name {
            case "WARNING": type = .warning
            case "ERROR": type = .error
            default: type = .success
            }
            let generator = self.notificationGenerator ?? UINotificationFeedbackGenerator()
            self.notificationGenerator = generator
            generator.notificationOccurred(type)
            generator.prepare()
            call.resolve()
        }
    }

    @objc func selection(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let generator = self.selectionGenerator ?? UISelectionFeedbackGenerator()
            self.selectionGenerator = generator
            generator.selectionChanged()
            generator.prepare()
            call.resolve()
        }
    }
}
