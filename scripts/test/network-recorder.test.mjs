import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import test from "node:test";
import { startRecorder } from "../../build/scripts/network-recorder.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

function requestTunnel(proxyUrl, targetPort, afterHeaders) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const socket = connect(Number(proxy.port), proxy.hostname);
    let buffer = Buffer.alloc(0);
    let headers;
    let body = Buffer.alloc(0);
    socket.setTimeout(5000, () => socket.destroy(new Error("CONNECT fixture timed out")));
    socket.once("connect", () => socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`));
    socket.on("data", (chunk) => {
      if (headers !== undefined) {
        body = Buffer.concat([body, chunk]);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      headers = buffer.subarray(0, end).toString("ascii");
      body = buffer.subarray(end + 4);
      afterHeaders?.(socket);
    });
    socket.once("error", reject);
    socket.once("close", () => resolve({ headers, body }));
  });
}

test("a reset after CONNECT closes the tunnel without injecting plaintext HTTP", async () => {
  const upstream = createServer((socket) => socket.once("data", () => socket.resetAndDestroy()));
  const port = await listen(upstream);
  const recorder = await startRecorder();
  try {
    const result = await requestTunnel(recorder.url, port, (socket) => socket.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x00])));
    assert.equal(result.headers, "HTTP/1.1 200 Connection Established");
    assert.equal(result.body.length, 0, "an established tunnel must not contain a proxy HTTP error response");
    assert.deepEqual(recorder.seen, [{ host: "127.0.0.1", kind: "connect", blocked: false, error: "ECONNRESET" }]);
  } finally {
    await recorder.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test("a connection refused before CONNECT succeeds still returns HTTP 502 with an error code", async () => {
  const upstream = createServer();
  const port = await listen(upstream);
  await new Promise((resolve) => upstream.close(resolve));
  const recorder = await startRecorder();
  try {
    const result = await requestTunnel(recorder.url, port);
    assert.equal(result.headers, "HTTP/1.1 502 Bad Gateway");
    assert.equal(result.body.length, 0);
    assert.deepEqual(recorder.seen, [{ host: "127.0.0.1", kind: "connect", blocked: false, error: "ECONNREFUSED" }]);
  } finally {
    await recorder.close();
  }
});
