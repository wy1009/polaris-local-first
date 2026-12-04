import XCTest

final class PairingTests: XCTestCase {
    func testLoginThenReopenOriginalConversation() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.alyssa.polaris")
        app.launch()

        let web = app.webViews.firstMatch
        let address = web.textFields["服务地址"]
        XCTAssertTrue(address.waitForExistence(timeout: 40), app.debugDescription)
        address.tap()
        address.typeText("https://127.0.0.1:47891")
        let password = web.secureTextFields["登录密码"]
        XCTAssertTrue(password.waitForExistence(timeout: 8), app.debugDescription)
        password.tap()
        password.typeText("simulator-login-test")
        let login = web.buttons["登录"]
        if login.exists && login.isHittable { login.tap() } else { password.typeText("\n") }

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
        openConversation()
        app.terminate()
        app.launch()
        // Depending on the saved frontstage, the shell restores either the room or its chat.
        let reply = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Confirmed on the server")).firstMatch
        if !reply.waitForExistence(timeout: 4) { openConversation() }
    }
}
