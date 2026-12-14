import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { arch, cpus, freemem, platform, release, totalmem } from "node:os";
import { promisify } from "node:util";
import { localIdentity, type LocalHardware } from "@mermaide/catalog";

interface HardwareSnapshot { readonly hostId?: string; readonly platform: string; readonly arch: string; readonly release: string; readonly cpu: string; readonly cores: number; readonly totalMemoryBytes: number; readonly availableMemoryBytes: number }
const execute = promisify(execFile);
const systemProbe = async (command: string, args: readonly string[]) => (await execute(command, [...args], { timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" } })).stdout;
const unknownHostInstance = randomUUID();
const systemSnapshot = async (): Promise<HardwareSnapshot> => {
  let hostId: string | undefined;
  try {
    if (platform() === "darwin") hostId = /"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]{36})"/.exec(await systemProbe("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))?.[1];
    else if (platform() === "linux") { const value = (await readFile("/etc/machine-id", "utf8")).trim(); if (/^[a-f0-9]{32}$/i.test(value)) hostId = value; }
    else if (platform() === "win32") hostId = /MachineGuid\s+REG_SZ\s+([A-Fa-f0-9-]{36})/.exec(await systemProbe("C:\\Windows\\System32\\reg.exe", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"]))?.[1];
  } catch { /* Without a stable OS identity, measured-here evidence expires when Core restarts. */ }
  return { ...(hostId ? { hostId } : {}), platform: platform(), arch: arch(), release: release(), cpu: cpus()[0]?.model ?? "", cores: cpus().length, totalMemoryBytes: totalmem(), availableMemoryBytes: freemem() };
};

/** Fixed native probes only: no shell, workspace executable, device serial or network request. */
export async function detectLocalHardware(options: { readonly machineId: string; readonly snapshot?: () => HardwareSnapshot | Promise<HardwareSnapshot>; readonly probe?: (command: string, args: readonly string[]) => Promise<string> }): Promise<LocalHardware> {
  const value = await (options.snapshot ?? systemSnapshot)(), probe = options.probe ?? systemProbe;
  const accelerators: LocalHardware["accelerators"][number][] = [];
  try {
    if (value.platform === "darwin") {
      const data: unknown = JSON.parse(await probe("/usr/sbin/system_profiler", ["SPDisplaysDataType", "-json"]));
      if (typeof data === "object" && data !== null && "SPDisplaysDataType" in data && Array.isArray(data.SPDisplaysDataType)) for (const device of data.SPDisplaysDataType.slice(0, 8)) {
        if (typeof device?.sppci_model !== "string" || !device.sppci_model.trim()) continue;
        const unified = value.arch === "arm64" && device.sppci_model.startsWith("Apple ");
        accelerators.push({ name: device.sppci_model.slice(0, 160), backend: "metal", memoryBytes: unified ? value.totalMemoryBytes : null, availableMemoryBytes: unified ? value.availableMemoryBytes : null, unified, driver: value.release });
      }
    } else if (value.platform === "linux" || value.platform === "win32") {
      const executable = value.platform === "linux" ? "/usr/bin/nvidia-smi" : "C:\\Windows\\System32\\nvidia-smi.exe";
      const text = await probe(executable, ["--query-gpu=name,memory.total,memory.free,driver_version", "--format=csv,noheader,nounits"]);
      for (const line of text.trim().split("\n").slice(0, 8)) {
        const [name, total, free, driver] = line.split(",").map(part => part.trim());
        const bytes = Number(total) * 1024 ** 2, available = Number(free) * 1024 ** 2;
        if (!name || !Number.isFinite(bytes) || !Number.isFinite(available) || bytes <= 0 || available < 0 || available > bytes) continue;
        accelerators.push({ name: name.slice(0, 160), backend: "cuda", memoryBytes: bytes, availableMemoryBytes: available, unified: false, driver: driver?.slice(0, 80) ?? null });
      }
    }
  } catch { /* Optional accelerator facts remain unknown; CPU facts are still useful. */ }
  const stable = { ...value, hostId: undefined, availableMemoryBytes: undefined, accelerators: accelerators.map(({ availableMemoryBytes: _available, ...device }) => device) };
  const classId = localIdentity(stable), supported = ["darwin", "linux", "win32"].includes(value.platform) && ["arm64", "x64"].includes(value.arch) && value.cpu.trim().length > 0 && value.cores > 0 && value.totalMemoryBytes > 0;
  return { id: localIdentity({ classId, machine: options.machineId, host: value.hostId ?? unknownHostInstance }), classId, platform: value.platform, arch: value.arch, cpu: value.cpu.slice(0, 160), cores: value.cores, totalMemoryBytes: value.totalMemoryBytes, availableMemoryBytes: Math.min(value.totalMemoryBytes, Math.max(0, value.availableMemoryBytes)), supported, accelerators };
}
