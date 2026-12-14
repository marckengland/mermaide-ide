# Run the companion relay

The optional relay forwards opaque packets between Core and a paired phone. It runs separately from the IDE. The [Companion guide](companion.md) covers desktop pairing, the phone app, approvals, and handoff. Running a relay alone does not grant phone access.

## Start a local relay

Use Node 24.21.0 or a later Node 24 patch. From the repository checkout, install only the relay workspace and its runtime dependencies:

```sh
npm ci --ignore-scripts --omit=dev --workspace @mermaide/relay --include-workspace-root=false
npm run start --workspace @mermaide/relay -- --host 127.0.0.1 --port 8787
```

The process prints its listening address. SIGTERM or SIGINT closes pending polls and stops the listener. Port `0` selects an available port for local fixtures.

For remote clients, place the listener behind an HTTPS reverse proxy. Keep the upstream private. Forward authorization headers and allow requests to remain open for at least 35 seconds. Disable request-body and authorization-header logging at the proxy. Endpoint encryption protects session content; the relay and proxy still see routing identifiers, traffic timing, sizes, and device registrations.

The service stores routing credentials as hashes and keeps queues and push registrations in memory. Restarting loses that delivery state. It does not write session packets to disk or receive endpoint encryption keys.

## Configure generic push notifications

Push is optional. Without credentials, encrypted delivery can continue, and wakeups report that delivery is unconfigured. A rejected push does not discard the queued packet. No provider account is created automatically.

On iOS, supply an APNs signing key file and the matching account and app identifiers through these environment variables:

- `MERMAIDE_RELAY_APNS_KEY_FILE`: path to the private `.p8` key.
- `MERMAIDE_RELAY_APNS_KEY_ID`: the ten-character key ID.
- `MERMAIDE_RELAY_APNS_TEAM_ID`: the ten-character team ID.
- `MERMAIDE_RELAY_APNS_TOPIC`: the app bundle identifier.
- `MERMAIDE_RELAY_APNS_SANDBOX`: `1` for the development APNs service, or `0` for production. The default is `0`.

The adapter signs ES256 provider tokens and sends HTTP/2 alert requests. See Apple's [token authentication](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) and [notification request reference](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns).

On Android, set `GOOGLE_APPLICATION_CREDENTIALS` to a Firebase service-account JSON file with permission to send FCM messages for its project. The adapter uses the service account to obtain a short-lived OAuth token, then calls the FCM HTTP v1 API. See Firebase's [server authorization and sending guide](https://firebase.google.com/docs/cloud-messaging/send/v1-api). No Firebase Admin SDK is installed.

Keep credential files outside the checkout and restrict their filesystem permissions. The loader accepts regular files up to 64 KiB and refuses symlinks. It reports incomplete or invalid configuration without printing credentials. The service reads process environment variables; it does not load `.env` files.

Both platforms receive only a generic attention or failure notice and an opaque route ID. Session titles, paths, prompts, replies, and approval details stay out of push payloads. The phone retrieves current details through the encrypted channel after opening the app. Provider rejection details stay out of public responses.

## Capacity and deployment limits

Default limits are 256 active routes, 64 KiB per packet, 256 KiB queued per route and direction, 8 MiB queued globally, and 32 queued packets per direction. An inactive route expires after two minutes. Each direction has at most one pending poll, lasting at most 25 seconds.

The relay limits each source IP to 1,000 requests and 20 route registrations per minute. It does not trust forwarded IP headers. A shared reverse proxy therefore shares this allowance unless it provides separate listeners. Queue overflow returns an error while preserving already queued packets.

Wakeups are limited to one per route per 30 seconds, with at most eight concurrent deliveries and a five-second delivery timeout. APNs tokens and FCM access tokens are cached within their validity windows. Provider connections and token caches remain local to this process.

Run one relay process for a route. There is no shared queue between replicas. Persistent delivery, multi-replica routing, and service-account provisioning are outside this implementation. Local HTTP/HTTP2 fixtures verify packet delivery, signing, payload privacy, and shutdown. Real push delivery still requires a configured account and device; automated checks send no real pushes.
