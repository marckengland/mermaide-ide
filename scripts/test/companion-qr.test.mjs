import { strict as assert } from "node:assert";
import { test } from "node:test";
import { toBuffer } from "qrcode";
import { decodePairingQr } from "../../build/scripts/companion-smoke.mjs";

test("the Linux pairing fixture decodes the PNG locally", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => {
    throw new Error("The QR decoder must use the installed WASM");
  });
  const payload = "mermaide://fixture/pairing";
  assert.equal(await decodePairingQr(await toBuffer(payload), "linux"), payload);
  assert.equal(network.mock.callCount(), 0);
});
