import XCTest

final class PairingTests: XCTestCase {
    func testLoginThenReopenOriginalConversation() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.alyssa.polaris")
        app.launch()

        let web = app.webViews.firstMatch
        let address = web.textFields["服务地址"]
        let password = web.secureTextFields["网关密码"]
        let keyboard = app.keyboards.firstMatch
        func fill(_ field: XCUIElement, with text: String) throws {
            XCTAssertTrue(field.waitForExistence(timeout: 45), app.debugDescription)
            // The sheet can move as WebKit adjusts its viewport for the keyboard.
            // Wait for keyboard focus before asking XCTest to send physical keystrokes.
            for _ in 0..<3 {
                field.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5)).tap()
                if keyboard.waitForExistence(timeout: 4) {
                    app.typeText(text)
                    return
                }
            }
            XCTFail("Keyboard did not appear for " + field.label)
        }
        try fill(address, with: "https://localhost:47891")
        try fill(password, with: "simulator-login-test")
        let login = web.buttons["登录"]
        if login.isHittable { login.tap() } else { app.typeText("\n") }

        // The WKWebView is briefly absent during reload; wait for the real, authenticated
        // workspace snapshot before navigating the relaunched shell.
        var request = URLRequest(url: URL(string: "https://localhost:47891/__test/workspace-loaded")!)
        request.timeoutInterval = 150
        let workspace = expectation(description: "App fetched authenticated workspace")
        let probe = URLSession.shared.dataTask(with: request) { _, response, _ in
            if (response as? HTTPURLResponse)?.statusCode == 200 { workspace.fulfill() }
        }
        probe.resume()
        defer { probe.cancel() }
        wait(for: [workspace], timeout: 160)

        func openConversation() {
            let chat = web.buttons["切换到对话"]
            XCTAssertTrue(chat.waitForExistence(timeout: 35), app.debugDescription)
            chat.tap()
            let reply = web.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS %@", "Confirmed on the server")
            ).firstMatch
            XCTAssertTrue(reply.waitForExistence(timeout: 20), app.debugDescription)
        }
        let collaborators = web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "协作者")).firstMatch
        XCTAssertTrue(collaborators.waitForExistence(timeout: 15), app.debugDescription)
        collaborators.tap()
        let profile = web.buttons["打开 顾守测试 的信息页"]
        XCTAssertTrue(profile.waitForExistence(timeout: 25), app.debugDescription)
        profile.tap()
        let nickname = web.textFields.matching(NSPredicate(format:"placeholderValue CONTAINS %@", "旅人")).firstMatch
        try fill(nickname, with: "phone-sync-fixture")
        let remoteChange = expectation(for: NSPredicate(format: "value == %@", "mac-sync-fixture"), evaluatedWith: nickname)
        wait(for: [remoteChange], timeout: 90)
        app.terminate()
        app.launch()
        let reply = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Confirmed on the server")).firstMatch
        if !reply.waitForExistence(timeout: 4) { openConversation() }
    }
}
