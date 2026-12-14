import { expect, it } from "vitest";
import { detectLocalHardware } from "../src/hardware.ts";
const GiB = 1024 ** 3;
const snapshot = { platform: "darwin", arch: "arm64", release: "25.0", cpu: "Apple M3", cores: 8, totalMemoryBytes: 16 * GiB, availableMemoryBytes: 8 * GiB };
it("detects unified memory without adding it to system RAM and keeps free memory out of identity", async () => {
  const probe = async () => JSON.stringify({ SPDisplaysDataType: [{ sppci_model: "Apple M3", spdisplays_cores: "10" }] });
  const a = await detectLocalHardware({ machineId: "local-one", snapshot: () => snapshot, probe });
  const b = await detectLocalHardware({ machineId: "local-one", snapshot: () => ({ ...snapshot, availableMemoryBytes: GiB }), probe });
  expect(a.accelerators).toEqual([{ name: "Apple M3", backend: "metal", memoryBytes: 16 * GiB, availableMemoryBytes: 8 * GiB, unified: true, driver: "25.0" }]);
  expect(b.id).toBe(a.id); expect(b.classId).toBe(a.classId); expect(b.availableMemoryBytes).toBe(GiB);
  expect((await detectLocalHardware({ machineId: "local-two", snapshot: () => snapshot, probe })).id).not.toBe(a.id);
  expect((await detectLocalHardware({ machineId: "local-one", snapshot: () => ({ ...snapshot, release: "26.0" }), probe })).id).not.toBe(a.id);
});
it("reads separate NVIDIA total/free VRAM and driver identity", async () => {
  const hardware = await detectLocalHardware({ machineId: "local", snapshot: () => ({ ...snapshot, platform: "linux", arch: "x64", cpu: "Fixture CPU" }), probe: async () => "Fixture GPU, 8192, 4096, 570.1\n" });
  expect(hardware.accelerators[0]).toEqual({ name: "Fixture GPU", backend: "cuda", memoryBytes: 8 * GiB, availableMemoryBytes: 4 * GiB, unified: false, driver: "570.1" });
});
it("keeps CPU detection usable when optional GPU probes fail and refuses unsupported architectures", async () => {
  const probe = async () => { throw new Error("not installed"); };
  const supported = await detectLocalHardware({ machineId: "local", snapshot: () => ({ ...snapshot, platform: "linux", arch: "x64" }), probe });
  expect(supported.supported).toBe(true); expect(supported.accelerators).toEqual([]);
  const unsupported = await detectLocalHardware({ machineId: "local", snapshot: () => ({ ...snapshot, platform: "unknown", arch: "mips" }), probe });
  expect(unsupported.supported).toBe(false);
});
it("distinguishes identical hardware on different hosts without exposing host identifiers", async () => {
  const probe = async () => JSON.stringify({ SPDisplaysDataType: [] });
  const a = await detectLocalHardware({ machineId: "copied-profile", snapshot: () => ({ ...snapshot, hostId: "private-host-a" }), probe });
  const b = await detectLocalHardware({ machineId: "copied-profile", snapshot: () => ({ ...snapshot, hostId: "private-host-b" }), probe });
  expect(a.classId).toBe(b.classId); expect(a.id).not.toBe(b.id); expect(JSON.stringify(a)).not.toContain("private-host-a");
});
