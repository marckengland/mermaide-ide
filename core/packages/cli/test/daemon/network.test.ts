import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonNetwork, readDaemonNetwork } from "../../src/daemon/network.ts";
const roots: string[] = []; afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it("persists acknowledged mode and refuses unsafe state before network initialization", () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-network-"))); roots.push(root); const file = join(root, "network.json");
 let mode = { localOnly: false, allowHosts: [] as string[] };
 const base = { mode: () => mode, log: () => ({}) as never, setMode: (next: { localOnly: boolean; allowHosts: readonly string[] }) => { mode = { localOnly: next.localOnly, allowHosts: [...next.allowHosts] }; return { mode, cut: 0 }; } };
 const privacy = daemonNetwork(base, file); privacy.setMode({ localOnly: true, allowHosts: ["example.invalid"] });
 expect(readDaemonNetwork(file)).toEqual({ localOnly: true, allowHosts: ["example.invalid"] });
 rmSync(file); symlinkSync(join(root, "outside"), file); expect(() => privacy.setMode({ localOnly: false, allowHosts: [] })).toThrow(); expect(mode.localOnly).toBe(true);
 expect(() => readDaemonNetwork(file)).toThrow();
});
