import XCTest

final class PairingTests: XCTestCase {
    func testPairThenReopenOriginalConversation() throws {
        continueAfterFailure = false
        let app = XCUIApplication(bundleIdentifier: "com.alyssa.polaris")
        app.launch()

        let web = app.webViews.firstMatch
        let address = web.textFields.firstMatch
        XCTAssertTrue(address.waitForExistence(timeout: 40), app.debugDescription)
        address.tap()
        address.typeText("http://127.0.0.1:47891")
        let code = web.textFields.element(boundBy: 1)
        code.tap()
        code.typeText(fixtureCode)
        let pair = web.buttons["配对设备"]
        if pair.exists && pair.isHittable { pair.tap() } else { code.typeText("\n") }

        func openConversation() {
            let room = web.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS %@", "Mobile fixture room")
            ).firstMatch
            XCTAssertTrue(room.waitForExistence(timeout: 35), app.debugDescription)
            room.tap()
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
