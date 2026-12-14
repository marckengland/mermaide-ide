import { createHash, hkdfSync } from "node:crypto";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { expect, it } from "vitest";
import { ClientHandshake, ServerHandshake } from "../src/index.ts";

it("matches a fixed handshake proof and independent Node-derived phone traffic key", () => {
  const keys = { version: 1 as const, relayUrl: "https://relay.example", routeId: "cc".repeat(32), relayToken: "bb".repeat(32), secret: "00".repeat(32) };
  const server = new ServerHandshake(keys, size => new Uint8Array(size).fill(1));
  expect(server.hello.auth).toBe("f81a500c60e9a3e8069d914195c3feecd0ebed9b60b05ce500566a67909e6028");
  const client = new ClientHandshake(keys, { random: size => new Uint8Array(size).fill(2) });
  const accepted = server.accept(client.respond(server.hello)), phone = client.finish(accepted.finish);
  const frame = phone.seal({ id: "request_0001", type: "list_sessions" });
  const salt = createHash("sha256").update(JSON.stringify(["mermaide-companion-v1", "cc".repeat(32), "01".repeat(32), "02".repeat(32)])).digest();
  const independent = new Uint8Array(hkdfSync("sha256", Buffer.alloc(32), salt, Buffer.from("mermaide-companion-phone-v1"), 32));
  const aad = Buffer.from(JSON.stringify([1, "cc".repeat(32), salt.toString("hex"), "phone", 1]));
  const plain = xchacha20poly1305(independent, Buffer.from("02".repeat(24), "hex"), aad).decrypt(Buffer.from(frame.body, "hex"));
  expect(JSON.parse(new TextDecoder().decode(plain))).toEqual({ id: "request_0001", type: "list_sessions" });
});
