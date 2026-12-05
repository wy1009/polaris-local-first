import Capacitor
import Foundation
import UIKit
import WebKit

@objc(SereinDashboardPlugin)
public final class SereinDashboardPlugin: CAPPlugin, CAPBridgedPlugin, WKNavigationDelegate, WKUIDelegate {
    public let identifier = "SereinDashboardPlugin"
    public let jsName = "SereinDashboard"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "layout", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    private var owner: String?
    private var browser: WKWebView?
    private var mask: UIView?
    private var login: SereinLogin?

    @objc public func layout(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let parent = self.bridge?.webView, let id = call.getString("id"),
                  let viewport = call.getDouble("viewport"), viewport > 0,
                  let rect = self.rect(call.getObject("rect")), let clip = self.rect(call.getObject("clip")) else {
                call.reject("无效的 Serein 显示区域"); return
            }
            if self.owner != id {
                self.dismiss()
                guard let vault = self.bridge?.plugin(withName: "NativeSecretStore") as? NativeSecretStorePlugin,
                      let login = vault.sereinLogin(), let value = call.getString("url"), let url = URL(string: value),
                      url.scheme == login.dashboard.scheme, url.host == login.dashboard.host,
                      self.port(url) == self.port(login.dashboard), url.user == nil, url.password == nil,
                      url.query == nil, url.fragment == nil,
                      url.path.range(of: "^/__serein/polaris-open/[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else { call.reject("请用网关密码登录"); return }
                self.owner = id
                self.login = login
                let configuration = WKWebViewConfiguration()
                configuration.websiteDataStore = .nonPersistent()
                let browser = WKWebView(frame: .zero, configuration: configuration)
                self.browser = browser
                browser.navigationDelegate = self
                browser.uiDelegate = self
                browser.accessibilityIdentifier = "SereinDashboard"
                let mask = UIView(); self.mask = mask
                mask.clipsToBounds = true
                parent.addSubview(mask); mask.addSubview(browser)
                browser.load(URLRequest(url: url))
            }
            let scale = parent.bounds.width / CGFloat(viewport)
            self.mask?.frame = clip.applying(CGAffineTransform(scaleX: scale, y: scale))
            self.mask?.isHidden = clip.width <= 0 || clip.height <= 0
            self.browser?.frame = rect.offsetBy(dx: -clip.minX, dy: -clip.minY)
                .applying(CGAffineTransform(scaleX: scale, y: scale))
            call.resolve()
        }
    }

    @objc public func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if self.owner == call.getString("id") { self.dismiss() }
            call.resolve()
        }
    }

    private func rect(_ obj: JSObject?) -> CGRect? {
        guard let obj, let x = obj["x"] as? NSNumber, let y = obj["y"] as? NSNumber,
              let w = obj["width"] as? NSNumber, let h = obj["height"] as? NSNumber else { return nil }
        return CGRect(x: x.doubleValue, y: y.doubleValue, width: w.doubleValue, height: h.doubleValue)
    }

    private func dismiss() {
        browser?.stopLoading()
        browser?.navigationDelegate = nil
        browser?.uiDelegate = nil
        mask?.removeFromSuperview()
        mask = nil; browser = nil; login = nil; owner = nil
    }

    private func port(_ url: URL) -> Int { url.port ?? (url.scheme == "https" ? 443 : 80) }

    public func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = action.targetFrame else { decisionHandler(.cancel); return }
        if target.isMainFrame {
            guard let url = action.request.url, let base = login?.dashboard,
                  url.scheme == base.scheme, url.host == base.host, port(url) == port(base) else {
                decisionHandler(.cancel); return
            }
        }
        decisionHandler(.allow)
    }

    private func dialogPresenter(_ webView: WKWebView, frame: WKFrameInfo) -> UIViewController? {
        guard webView === browser, frame.isMainFrame, mask?.isHidden == false,
              let controller = bridge?.viewController, controller.viewIfLoaded?.window != nil,
              controller.presentedViewController == nil else { return nil }
        return controller
    }

    public func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard let controller = dialogPresenter(webView, frame: frame) else { completionHandler(false); return }
        let alert = UIAlertController(title: "Serein", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        controller.present(alert, animated: true)
    }

    public func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard let controller = dialogPresenter(webView, frame: frame) else { completionHandler(); return }
        let alert = UIAlertController(title: "Serein", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler() })
        controller.present(alert, animated: true)
    }
}

struct SereinLogin: Decodable {
    let dashboard: URL
}
