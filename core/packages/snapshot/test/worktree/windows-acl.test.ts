import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { WindowsDirectoryAcl } from "../../src/worktree/windows-acl.ts";
import { fixture } from "./fixture.ts";

const execute = promisify(execFile);
const everyone = "*S-1-1-0";
const icacls = (file: string, ...args: string[]) => execute(path.join(process.env.SystemRoot!, "System32", "icacls.exe"), [file, ...args], { windowsHide: true });

it.runIf(process.platform === "win32")("checks fresh ACLs after verifier preload and closes unused startup helpers", async () => {
  const h = await fixture();
  const worktrees = path.join(h.dataDir, "worktrees");
  const pending = WorktreeManager.prepareOpen(h.dataDir);
  const unused = WorktreeManager.prepareOpen(h.dataDir);
  try {
    unused.close();
    await icacls(worktrees, "/grant", `${everyone}:(OI)(CI)(IO)W`);
    try {
      await expect(pending.open(h.input).then(manager => manager.close())).rejects.toMatchObject({
        code: "unsafe", message: expect.stringContaining("grants access to another Windows principal"),
      });
    } finally { await icacls(worktrees, "/remove:g", everyone); }
    await expect(h.manager.list()).resolves.toEqual([]);
  } finally {
    unused.close();
    pending.close();
    await h.dispose();
  }
});

it.runIf(process.platform === "win32")("rechecks the Windows ACL and refuses a new grant to other users", async () => {
  const h = await fixture();
  const worktrees = path.join(h.dataDir, "worktrees");
  try {
    await expect(h.manager.list()).resolves.toEqual([]);
    // An inherit-only grant can expose files created beneath an apparently private directory.
    await icacls(worktrees, "/grant", `${everyone}:(OI)(CI)(IO)W`);
    try {
      const expected = { code: "unsafe", message: expect.stringContaining("grants access to another Windows principal") };
      const acl = new WindowsDirectoryAcl();
      try {
        await expect(Promise.allSettled([
          acl.verify([h.dataDir]),
          acl.verify([worktrees]),
          acl.verify([h.dataDir]),
        ])).resolves.toEqual([
          { status: "fulfilled", value: undefined },
          { status: "rejected", reason: expect.objectContaining(expected) },
          { status: "fulfilled", value: undefined },
        ]);
      } finally { acl.close(); }
      await expect(h.manager.configure({ concurrency: 1, basePort: 3000 })).rejects.toMatchObject(expected);
      await expect(WorktreeManager.open(h.input).then(manager => manager.close())).rejects.toMatchObject(expected);
    } finally {
      await icacls(worktrees, "/remove:g", everyone);
    }
    await expect(h.manager.settings()).resolves.toEqual({ concurrency: 3, basePort: 3000 });
  } finally {
    await h.dispose();
  }
});
