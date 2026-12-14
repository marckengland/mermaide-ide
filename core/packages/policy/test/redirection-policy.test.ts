// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/execpolicy/tests/redirection_policy.rs
//
// Modified by the Mermaide contributors: the same commands against a Mermaide deny rule
// (`printf probe`) in a user permissions.yaml, instead of Codewhale's denied-prefix list and typed
// rule. "Forbidden under Never" becomes "denied". Codewhale's "allowed" for quoted operators
// becomes "not denied" (Mermaide still asks before an unknown command or a redirect that writes).
// `expanded_commands` becomes the argv of the commands `analyzeShell` finds, and the trusted-grant
// case uses an allow rule.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { analyzeShell, initShellParser } from "../src/index.ts";
import { fixture, shell } from "./support.ts";

const denyProbe = { version: 1, rules: [{ kind: "shell", pattern: "printf probe", decision: "deny" }] };
const commandsOf = (command: string): string[] => analyzeShell(command).commands.map((each) => each.effective.join(" "));

beforeAll(async () => {
  await initShellParser();
});

describe("redirection policy", () => {
  it("redirection syntax keeps deny rules", async () => {
    const { engine } = await fixture({ user: denyProbe });
    for (const command of [
      "printf probe",
      "printf>marker probe",
      "printf>>marker probe",
      "printf<marker probe",
      "printf<>marker probe",
      "printf>|marker probe",
      "printf>&1 probe",
      "printf<&0 probe",
      "printf&>marker probe",
      "printf&>>marker probe",
      "printf<<END probe\ntext\nEND",
      "printf<<-END probe\n\ttext\nEND",
      "printf<<<text probe",
      ">marker printf probe",
      "2>marker printf probe",
      "{output}>marker printf probe",
      "printf 2>marker probe",
      "printf 2>&1 probe",
      "printf 3<&0 probe",
      "printf 3>&- probe",
      "printf >'marker with spaces' probe",
      'printf >"marker with spaces" probe',
      "printf >marker\\ with\\ spaces probe",
      "printf >one 2>two probe",
      "printf >$(echo marker) probe",
      "printf >`echo marker` probe",
      "printf >${marker:-out} probe",
      "printf > >(cat) probe",
      "env >marker printf probe",
      "sh >marker -c 'printf probe'",
      "$(echo) sh >marker -c 'printf probe'",
      "echo ok; >marker printf probe",
    ]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
  });

  it("substitutions in redirect targets keep their own denials", async () => {
    const { engine } = await fixture({ user: denyProbe });
    for (const command of ["echo >$(printf probe)", "echo >`printf probe`", 'echo >"$(printf probe)"', "echo >${output:-$(printf probe)}", "echo > >(printf probe)", "echo < <(printf probe)", "echo <<<$(printf probe)"]) {
      expect(shell(engine, command).decision, command).toBe("deny");
    }
  });

  it("quoted operators and redirect targets stay data", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [{ kind: "shell", pattern: "printf", decision: "deny" }] } });
    for (const command of ["echo probe", "'printf>marker' probe", '"printf<marker" probe', "printf\\>marker probe", "echo >printf probe", ">printf echo probe", "echo >'$(printf probe)'", "echo >marker\\>printf probe"]) {
      expect(shell(engine, command).decision, command).not.toBe("deny");
    }
    for (const [command, expected] of [
      ["echo '2'>marker probe", "echo 2 probe"],
      ["echo \\2>marker probe", "echo 2 probe"],
      ["echo 2 >marker probe", "echo 2 probe"],
      ["printf2>marker probe", "printf2 probe"],
      ["echo '{output}'>marker probe", "echo {output} probe"],
    ] as const) {
      expect(commandsOf(command), command).toContain(expected);
    }
  });

  it("removing redirections doesn't widen an allow", async () => {
    const { engine } = await fixture({ user: { version: 1, rules: [{ kind: "shell", pattern: "printf *", decision: "allow" }] } });
    expect(shell(engine, "printf probe").decision).toBe("allow");
    expect(shell(engine, ">marker printf probe").decision).toBe("ask");
  });

  it.runIf(process.platform !== "win32")("the real shell's words agree with the commands the policy checks", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mermaide-policy-sh-"));
    try {
      for (const command of ["printf>marker probe", ">marker printf probe", "printf 2>&1 >marker probe"]) {
        execFileSync("/bin/sh", ["-c", command], { cwd: dir });
        expect(readFileSync(path.join(dir, "marker"), "utf8")).toBe("probe");
        expect(commandsOf(command)).toContain("printf probe");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
