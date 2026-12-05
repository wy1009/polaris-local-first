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

        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: address)
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 30), .completed, app.debugDescription)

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
        web.buttons["打开 服务端协作者 的信息页"].tap()
        web.buttons["记忆"].tap()
        XCTAssertTrue(app.buttons["条目记忆"].waitForExistence(timeout: 20), app.debugDescription)
        app.buttons["删除测试条目"].tap()
        app.alerts["Serein"].buttons["确定"].tap()
        XCTAssertTrue(app.buttons["已删除"].waitForExistence(timeout: 5))
        app.terminate()
        app.launch()
        openConversation()
        app.terminate()
        app.launch()
        // Depending on the saved frontstage, the shell restores either the room or its chat.
        let reply = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Confirmed on the server")).firstMatch
        if !reply.waitForExistence(timeout: 4) { openConversation() }
    }
}
