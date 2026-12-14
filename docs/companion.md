# Use Mermaide Companion

The optional phone app connects to one workspace through a [self-hosted relay](companion-relay.md). Core makes an outbound connection; you do not expose Core's local API. Pairing is off until you start it from the desktop. Reading sessions, pairing, handoff, and changing notification settings make no model requests.

## Pair a phone

1. Start your relay behind HTTPS. Keep the relay URL available on the phone and desktop.
2. In the IDE, run **Mermaide: Pair a Phone** and enter the HTTPS origin. Review the destination before continuing.
3. Open Companion and scan the desktop QR. If camera access is unavailable, run **Mermaide: Copy Phone Pairing Code** on the desktop and paste it into the phone. This command asks before writing a private credential to the system clipboard; clipboard synchronization can copy it elsewhere.
4. Compare the phone's fingerprint with the native desktop confirmation dialog. Accept only when they match. The phone cannot read sessions or send actions before this confirmation.

The QR expires after two minutes. Closing its panel cancels an unconfirmed pairing. A replacement pairing revokes the previous phone. Use **Mermaide: Review Paired Phone** to inspect or revoke access. Revocation blocks new phone actions; already admitted Core work follows normal session controls. **Forget pairing** removes the phone's local credential. Revoke on the desktop as well if a credential might have been copied.

Desktop keys use the configured OS keychain. The phone uses SecureStore with a device-bound, unlocked-only accessibility setting. Backup import does not restore pairing trust. Restarting either endpoint creates a new authenticated channel; counters and traffic keys are never restored from a phone backup.

## Continue work and answer attention

Choose an existing session to read paged history or send a reply. Replies use Core's normal turn, permission, budget, and review gates. A queued reply can reconnect with the same operation identity, so a lost acknowledgement does not create a second turn.

Review all displayed context before answering an attention card. Change review includes the full bounded diff. A changed or already resolved request is rejected. Requests whose complete context cannot fit on the phone direct you to the IDE. Unknown projected costs or reservations stay **Unknown**. Raising a budget requires an explicit positive USD limit.

**End session** stops active work, its runtime goal, and non-kept processes; it keeps history. **Open in IDE** opens the same saved session on the desktop. Conversely, run **Mermaide: Send Session to Phone** from an open desktop session, then choose **Open sent session** on the phone. Handoff does not create a second session or model call.

The app pauses its connection and hides session content when it becomes inactive. Opening it refreshes current state. A connection error cannot prove whether a credential was revoked or the relay is temporarily unavailable; check the desktop before pairing again.

## Notifications

Choose **Enable notifications** on a paired phone. This requests native permission and registers its APNs or FCM device token through the encrypted channel. No Expo push service or Expo account is used. Configure the matching native application and [relay push credentials](companion-relay.md#configure-generic-push-notifications) before expecting delivery.

Push contains only generic attention/failure text and an opaque route ID. It never carries a session title, prompt, file path, reply, or approval. Open the app to retrieve current details. Permission denial or delivery failure leaves desktop attention intact. Simulator checks do not prove delivery to a physical device.

## Build and verify locally

Use the repository's Node 24 and install the approved locked dependencies. The app is in `apps/companion`. It uses the approved Expo 58 SDK; desktop and CLI React versions are independent. The wrapper disables Expo telemetry and dotenv loading. Development startup stays on localhost unless you explicitly choose another interface.

```sh
npm run typecheck --workspace @mermaide/companion-app
npm run check:protocol --workspace @mermaide/companion-app
npm run export:ios --workspace @mermaide/companion-app -- /absolute/temporary/ios-export
```

The protocol check starts isolated Core, HTTPS relay, and scripted provider fixtures. It verifies fingerprint gating, lost-acknowledgement recovery, a question answer, and revocation. Its two model requests are local fakes and cost nothing.

On macOS, install Xcode with an iOS Simulator runtime and CocoaPods. Generate the native project from the template already included in the locked Expo package:

```sh
cd apps/companion
EXPO_OFFLINE=1 node scripts/expo.mjs prebuild --platform ios --template node_modules/expo/template.tgz --no-install
cd ios
pod install
cd ../../..
npm run check:ios --workspace @mermaide/companion-app
```

The native check creates its own simulator and temporary Core workspace. It trusts a fixture CA only inside that simulator, uses Xcode's ad-hoc simulator signing, and removes the simulator afterward. No Apple account, distribution certificate, host keychain credential, or paid provider is needed. It verifies actual native pairing, replies, a question answer, saved-key restart, handoff, revocation, forgetting, and original-license display. Logs and the XCTest result bundle remain in the printed private temporary evidence directory.

The export generates offline original notices from actual Metro inputs and pinned native source texts, then embeds them in the final Hermes bundle. **Third-party notices** is available before pairing and while connected. A Hermes export is not a signed mobile release or proof of its native binary dependency closure. Distribution signing, physical-camera behavior, physical-device push delivery, Android native builds, and final mobile binary notice review remain release verification work. No mobile binary has been published.

## Security limits

The protocol uses HMAC-authenticated fresh handshakes, HKDF direction keys, and XChaCha20-Poly1305 frames. Route, direction, connection, and sequence are authenticated. A relay can delay, drop, or observe traffic metadata but does not receive endpoint encryption keys. HTTPS remains required for normal use.

This version has no forward secrecy: a leaked pairing secret combined with recorded bootstrap traffic can expose the derived pairing key. Keep QR codes private, pair only with your trusted desktop, and revoke a compromised credential. The relay uses bounded in-memory delivery; it is not a durable message queue. See its [deployment limits](companion-relay.md#capacity-and-deployment-limits).
