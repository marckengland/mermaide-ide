import { describe, expect, it } from "vitest";
import { parseCommand } from "../src/args.ts";
import { networkFromEnv, replyLanguageFromEnv } from "../src/serve.ts";

describe("parseCommand", () => {
  it("parses serve with defaults and flags", () => {
    expect(parseCommand(["serve"])).toEqual({ ok: true, command: { kind: "serve", args: { hostname: "127.0.0.1", port: 0, handshake: false, logLevel: "info" } } });
    expect(parseCommand(["serve", "--port", "4096", "--data-dir", "/tmp/m", "--workspace", "/w", "--handshake", "--log-level", "debug"])).toEqual({
      ok: true,
      command: { kind: "serve", args: { hostname: "127.0.0.1", port: 4096, dataDir: "/tmp/m", workspace: "/w", handshake: true, logLevel: "debug" } },
    });
  });

  it("refuses any bind address other than 127.0.0.1", () => {
    expect(parseCommand(["serve", "--hostname", "0.0.0.0"])).toEqual({ ok: false, message: "--hostname: the Core only binds to 127.0.0.1" });
  });

  it("refuses bad ports, unknown flags, and unknown commands", () => {
    expect(parseCommand(["serve", "--port", "70000"])).toMatchObject({ ok: false });
    expect(parseCommand(["serve", "--port", "abc"])).toMatchObject({ ok: false });
    expect(parseCommand(["serve", "--cors", "*"])).toMatchObject({ ok: false });
    expect(parseCommand(["deploy"])).toEqual({ ok: false, message: "Unknown command: deploy" });
  });

  it("parses dogfood (task 3.10)", () => {
    expect(parseCommand(["dogfood"])).toEqual({ ok: true, command: { kind: "dogfood", args: { json: false } } });
    expect(parseCommand(["dogfood", "--data-dir", "/tmp/m", "--json"])).toEqual({ ok: true, command: { kind: "dogfood", args: { dataDir: "/tmp/m", json: true } } });
    expect(parseCommand(["dogfood", "--send"])).toMatchObject({ ok: false });
  });

  it("has help and version", () => {
    expect(parseCommand([])).toEqual({ ok: true, command: { kind: "help" } });
    expect(parseCommand(["--version"])).toEqual({ ok: true, command: { kind: "version" } });
  });
});

describe("networkFromEnv", () => {
  it("reads CA files, local-only mode, and the allowlist", () => {
    expect(networkFromEnv({})).toEqual({ caFiles: [], localOnly: false, allowHosts: [] });
    const sep = process.platform === "win32" ? ";" : ":";
    expect(networkFromEnv({ NODE_EXTRA_CA_CERTS: "/a.pem", MERMAIDE_CA_FILES: `/b.pem${sep}/c.pem`, MERMAIDE_LOCAL_ONLY: "1", MERMAIDE_LOCAL_ONLY_ALLOW: " gpu.lan, 10.0.0.5 ," })).toEqual({
      caFiles: ["/a.pem", "/b.pem", "/c.pem"],
      localOnly: true,
      allowHosts: ["gpu.lan", "10.0.0.5"],
    });
  });
});

describe("replyLanguageFromEnv", () => {
  it("reads the IDE's display language and the reply-language setting the extension passes (task 4.3)", () => {
    expect(replyLanguageFromEnv({})).toEqual({});
    expect(replyLanguageFromEnv({ MERMAIDE_DISPLAY_LANGUAGE: "de" })).toEqual({ displayLanguage: "de" });
    expect(replyLanguageFromEnv({ MERMAIDE_DISPLAY_LANGUAGE: " ja ", MERMAIDE_REPLY_LANGUAGE: " pt-BR " })).toEqual({ displayLanguage: "ja", override: "pt-BR" });
    expect(replyLanguageFromEnv({ MERMAIDE_DISPLAY_LANGUAGE: "", MERMAIDE_REPLY_LANGUAGE: "  " })).toEqual({});
  });
});
