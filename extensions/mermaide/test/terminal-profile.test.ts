import { describe, expect, it } from "vitest";
import { terminalProfileEnv } from "../src/editor/terminal-profile.ts";

describe("terminal-profile runtime settings", () => {
  it("uses the configured macOS shell path and preserves profile arguments as argv data", () => {
    expect(terminalProfileEnv({ platform: "darwin", defaultProfile: "Custom", profiles: { Custom: { path: "/Applications/Tools/My Shell", args: ["-l", "literal $(touch nope)"] } }, env: { SHELL: "/bin/zsh" }, exists: () => true })).toEqual({ MERMAIDE_SHELL: "/Applications/Tools/My Shell", MERMAIDE_SHELL_ARGS: '["-l","literal $(touch nope)"]', MERMAIDE_SHELL_TIMEOUT_SEC: "120", MERMAIDE_MAX_REWRITE_TOKENS: "10000" });
  });
  it("selects the first available Windows candidate with environment variable expansion", () => {
    const shell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const result = terminalProfileEnv({ platform: "win32", defaultProfile: "PowerShell", profiles: { PowerShell: { path: ["${env:windir}\\missing.exe", "${env:windir}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"], args: ["-NoLogo"] } }, env: { WINDIR: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe" }, exists: (file) => file === shell, timeoutSec: 600, maxRewriteTokens: 25000 });
    expect(result.MERMAIDE_SHELL).toBe(shell); expect(JSON.parse(result.MERMAIDE_SHELL_ARGS)).toEqual(["-NoLogo"]); expect(result.MERMAIDE_SHELL_TIMEOUT_SEC).toBe("600"); expect(result.MERMAIDE_MAX_REWRITE_TOKENS).toBe("25000");
  });
  it("uses inherited shells for unset or source-only profiles, without borrowing another shell's arguments", () => {
    expect(terminalProfileEnv({ platform: "linux", defaultProfile: "Detected", profiles: { Detected: { source: "detected", args: ["-NoProfile"] } }, env: { SHELL: "/bin/fish" } }).MERMAIDE_SHELL_ARGS).toBe("[]");
    expect(terminalProfileEnv({ platform: "linux", env: { SHELL: "/bin/fish" } }).MERMAIDE_SHELL).toBe("/bin/fish");
    expect(terminalProfileEnv({ platform: "win32", env: { COMSPEC: "cmd.exe" } }).MERMAIDE_SHELL).toBe("cmd.exe");
  });
  it("uses the native resolved shell for source-only profiles and keeps their literal arguments", () => {
    const result = terminalProfileEnv({ platform: "win32", detectedShell: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", defaultProfile: "PowerShell", profiles: { PowerShell: { source: "PowerShell", args: ["-NoLogo"] } }, env: { COMSPEC: "cmd.exe" } });
    expect(result.MERMAIDE_SHELL).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe"); expect(JSON.parse(result.MERMAIDE_SHELL_ARGS)).toEqual(["-NoLogo"]);
  });
  it("falls back safely for invalid bounds, unresolved substitutions and non-argv arguments", () => {
    const result = terminalProfileEnv({ platform: "darwin", defaultProfile: "Invalid", profiles: { Invalid: { path: "${command:unsafe}", args: "-c arbitrary" } }, env: { SHELL: "/bin/zsh" }, timeoutSec: 601, maxRewriteTokens: -1 });
    expect(result.MERMAIDE_SHELL).toBe("/bin/zsh"); expect(result.MERMAIDE_SHELL_ARGS).toBe("[]"); expect(result.MERMAIDE_SHELL_TIMEOUT_SEC).toBe("120"); expect(result.MERMAIDE_MAX_REWRITE_TOKENS).toBe("10000");
  });
});
