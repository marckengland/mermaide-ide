import XCTest
import UIKit
import UniformTypeIdentifiers

final class CompanionUITests: XCTestCase {
  private func control(_ path: String, method: String = "GET", body: [String: Any]? = nil) throws -> [String: Any] {
    let resource = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "CompanionFixture", withExtension: "json"))
    let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: resource)) as? [String: String])
    var request = URLRequest(url: try XCTUnwrap(URL(string: try XCTUnwrap(fixture["origin"]) + path)))
    request.httpMethod = method
    request.setValue("Bearer " + (try XCTUnwrap(fixture["token"])), forHTTPHeaderField: "Authorization")
    if let body = body { request.httpBody = try JSONSerialization.data(withJSONObject: body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
    let ready = expectation(description: "Isolated fixture response")
    var result: [String: Any]?, failure: Error?, status = 0
    URLSession.shared.dataTask(with: request) { data, response, error in
      failure = error; status = (response as? HTTPURLResponse)?.statusCode ?? 0
      if let data = data { result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] }
      ready.fulfill()
    }.resume()
    wait(for: [ready], timeout: 15)
    if let failure = failure { throw failure }
    XCTAssertEqual(status, 200, "The isolated fixture must accept only its authorized requests.")
    return try XCTUnwrap(result)
  }

  @MainActor private func visible(_ element: XCUIElement, timeout: TimeInterval = 20) {
    XCTAssertTrue(element.waitForExistence(timeout: timeout))
  }
  @MainActor private func screenshot(_ app: XCUIApplication, _ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot()); attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
  }

  @MainActor func testNativePairReplyReconnectHandoffAndRevoke() throws {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "org.mermaide.companion"); app.launch()
    visible(app.buttons["Scan desktop QR"])
    XCTAssertFalse(app.staticTexts["Pairing storage is unavailable. Unlock the device and try again."].exists)
    let offer = try control("/offer"), code = try XCTUnwrap(offer["code"] as? String), sessionId = try XCTUnwrap(offer["sessionId"] as? String)
    // A local-only expiring clipboard avoids putting an ephemeral credential in XCTest typeText logs.
    UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: code]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
    let field = app.secureTextFields["Private pairing code"]; visible(field); field.tap(); field.press(forDuration: 1.2)
    let paste = app.menuItems["Paste"].exists ? app.menuItems["Paste"] : app.buttons["Paste"]
    visible(paste); paste.tap()
    let connect = app.buttons["Connect"]; visible(connect); XCTAssertTrue(connect.isEnabled); connect.tap()
    let review = app.alerts["Connect to this relay?"]; visible(review); review.buttons["Connect"].tap()
    visible(app.staticTexts["Confirm on desktop"])
    let pending = try control("/status"), status = try XCTUnwrap(pending["status"] as? [String: Any]), device = try XCTUnwrap(status["device"] as? [String: Any]), fingerprint = try XCTUnwrap(device["fingerprint"] as? String)
    visible(app.staticTexts["Device fingerprint: " + fingerprint.map(String.init).joined(separator: " ")])
    XCTAssertEqual(pending["calls"] as? Int, 0); XCTAssertFalse(app.buttons["Native QA session, Idle"].exists)
    _ = try control("/confirm", method: "POST", body: ["fingerprint": fingerprint])
    visible(app.staticTexts["Connected"]); visible(app.buttons["Native QA session, Idle"])
    XCTAssertEqual(try control("/status")["calls"] as? Int, 0)
    app.buttons["Native QA session, Idle"].tap()
    visible(app.staticTexts["Session ID: " + sessionId])
    let reply = app.textViews["Reply to this session"]; visible(reply); reply.tap(); reply.typeText("Hello from the isolated iOS fixture")
    app.buttons["Send reply"].tap()
    visible(app.staticTexts["Question"])
    let answer = app.textViews["Your answer"]; visible(answer); answer.tap(); answer.typeText("Use the native path")
    app.buttons["Send answer"].tap()
    visible(app.staticTexts["Native reply received."])
    XCTAssertEqual(try control("/status")["calls"] as? Int, 2)
    screenshot(app, "paired-native-session")
    app.terminate(); app.launch(); visible(app.staticTexts["Connected"])
    XCTAssertEqual(try control("/status")["calls"] as? Int, 2)
    _ = try control("/handoff", method: "POST"); visible(app.buttons["Open sent session"]); app.buttons["Open sent session"].tap(); visible(app.staticTexts["Session ID: " + sessionId])
    _ = try control("/revoke", method: "POST")
    visible(app.buttons["Reconnect"])
    XCTAssertFalse(app.staticTexts["Native reply received."].exists); XCTAssertEqual(try control("/status")["calls"] as? Int, 2)
    app.buttons["Forget pairing"].tap(); app.alerts["Forget this phone’s pairing?"].buttons["Forget pairing"].tap()
    visible(app.buttons["Scan desktop QR"])
    app.terminate(); app.launch(); visible(app.buttons["Scan desktop QR"]); XCTAssertFalse(app.buttons["Connect"].isEnabled)
    screenshot(app, "unpaired-after-revocation")
    app.buttons["Third-party notices"].tap(); visible(app.buttons["boost@1.84.0"]); app.buttons["boost@1.84.0"].tap()
    visible(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Boost Software License - Version 1.0")).firstMatch)
    app.buttons["All components"].tap(); app.buttons["Back to companion"].tap(); visible(app.buttons["Scan desktop QR"])
  }
}
