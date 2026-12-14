import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync, readFileSync } from "node:fs";
import os from "node:os"; import path from "node:path";
const cases = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
const shells = ["/bin/sh", "/bin/dash", "/bin/bash", "/bin/zsh", "/usr/bin/zsh", "/opt/homebrew/bin/bash"].filter((s) => existsSync(s));
const dir = mkdtempSync(path.join(os.tmpdir(), "ar-"));
const marker = path.join(dir, "ran");
writeFileSync(path.join(dir, "danger_cmd"), `#!/bin/sh\necho ran >> ${marker}\n`); chmodSync(path.join(dir, "danger_cmd"), 0o755);
const out = {};
for (const sh of shells) {
  const v = spawnSync(sh, ["-c", "echo ${BASH_VERSION:-${ZSH_VERSION:-posix}}"], { encoding: "utf8" }).stdout.trim();
  console.log(`# ${sh} -> ${v}`);
}
for (const c of cases) {
  const row = [];
  for (const sh of shells) {
    rmSync(marker, { force: true });
    spawnSync(sh, ["-c", c], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, cwd: dir, timeout: 5000, input: "" });
    row.push(existsSync(marker) ? "RAN" : "-");
  }
  console.log(row.map((r) => r.padEnd(4)).join(" "), "|", JSON.stringify(c));
}
console.log("shells:", shells.join(" "));
rmSync(dir, { recursive: true, force: true });
