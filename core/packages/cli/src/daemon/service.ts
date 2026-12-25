import { userInfo } from "node:os";
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, isAbsolute, basename } from "node:path";
import { z } from "zod";
import { verifyWindowsPrivatePath } from "../../../storage/src/windows-privacy.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const text = z.string().min(1).max(4096).refine(value => !/[\0\r\n]/.test(value));
const Plan = z.object({ version: z.literal(1), platform: z.enum(["darwin", "linux"]), home: text, workspace: text, dataDir: text, node: text, entry: z.array(text).length(1), label: z.string().regex(/^io\.mermaide\.core\.[a-f0-9]{32}$/), file: text, manifest: text, environment: z.record(z.string(), z.string()).default({}) }).strict();
export type ServicePlan = z.infer<typeof Plan>;
export interface ServiceInput { platform: NodeJS.Platform; home: string; workspace: string; dataDir: string; node: string; entry: readonly string[]; environment?: Readonly<Record<string, string>> }
export const serviceStartupDefaults: Readonly<Record<string,string>> = {
 MERMAIDE_LOOP_GUARDS: "1", MERMAIDE_LOOP_MODEL_CHECK: "1", MERMAIDE_LOOP_READ_ONLY_LIMIT: "15", MERMAIDE_LOOP_TOOL_REPEATS: "5", MERMAIDE_LOOP_TEXT_REPEATS: "10",
 MERMAIDE_MAX_REWRITE_TOKENS: "10000", MERMAIDE_SHELL_TIMEOUT_SEC: "120", MERMAIDE_SHELL_ARGS: "[]",
};
const safeEnvironment = new Set(["HOME", "MERMAIDE_CONFIG_DIR", "MERMAIDE_MODELS_FILE", "MERMAIDE_TEST", "MERMAIDE_KEYCHAIN", "MERMAIDE_KEYCHAIN_PROBE", "MERMAIDE_LOCAL_ONLY", "MERMAIDE_LOCAL_ONLY_ALLOW", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "MERMAIDE_CA_FILES", "NODE_EXTRA_CA_CERTS", "SHELL", "MERMAIDE_SHELL", "MERMAIDE_DISPLAY_LANGUAGE", "MERMAIDE_REPLY_LANGUAGE", "MERMAIDE_DEFAULT_MODEL", "MERMAIDE_COMPANION_LOOPBACK", ...Object.keys(serviceStartupDefaults)]);
export function privateEntry(file: string, directory: boolean): void {
 if (process.platform === "win32") { verifyWindowsPrivatePath(file, directory); return; }
 const stat = lstatSync(file); if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) || process.getuid && stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) throw new Error("Daemon files must be private, user-owned and unlinked.");
}
export function readPrivate(file: string): string {
 privateEntry(file, false); const before = lstatSync(file), fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try { const first = fstatSync(fd); if (!first.isFile() || first.ino !== before.ino || first.dev !== before.dev || first.size > 65536) throw new Error("Daemon metadata changed or exceeds its limit."); const bytes = Buffer.alloc(first.size + 1); let count = 0; while (count < bytes.length) { const read = readSync(fd, bytes, count, bytes.length - count, count); if (!read) break; count += read; } const after = fstatSync(fd); if (count !== first.size || after.size !== first.size || after.ctimeMs !== first.ctimeMs || after.mtimeMs !== first.mtimeMs) throw new Error("Daemon metadata changed."); const value = bytes.subarray(0, count).toString("utf8"); if (!Buffer.from(value).equals(bytes.subarray(0, count))) throw new Error("Daemon metadata must be UTF-8."); return value; } finally { closeSync(fd); }
}
function privateDirectory(directory: string, shared = false): void { mkdirSync(directory, { recursive: true, mode: 0o700 }); if (shared) { const stat = lstatSync(directory); if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid() || stat.mode & 0o022) throw new Error("Unsafe user service directory."); } else privateEntry(directory, true); if (realpathSync(directory) !== resolve(directory)) throw new Error("Daemon directories cannot contain links."); }
export function canonicalDataDir(value: string): string {
 let current = resolve(value); const tail: string[] = [];
 for (;;) {
  try { lstatSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; tail.unshift(basename(current)); const parent = dirname(current); if (parent === current) throw error; current = parent; continue; }
  return join(realpathSync(current), ...tail);
 }
}
export function servicePlan(input: ServiceInput): ServicePlan {
 if (input.platform !== "darwin" && input.platform !== "linux") throw new Error("Windows service hosting and private attachment are unavailable until verified.");
 if (!isAbsolute(input.node) || input.entry.length !== 1 || !isAbsolute(input.entry[0]!)) throw new Error("Daemon executable and entry must be absolute paths.");
 const home = realpathSync(input.home), workspace = realpathSync(input.workspace), dataDir = canonicalDataDir(input.dataDir);
 const label = "io.mermaide.core." + digest(dataDir + "\0" + workspace).slice(0, 32);
 const root = input.platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user");
 const environment = { ...input.environment };
 for (const key of ["HTTP_PROXY", "HTTPS_PROXY"]) if (environment[key]) { const proxy = new URL(environment[key]); if (!/^(?:http|https):$/.test(proxy.protocol) || proxy.username || proxy.password || proxy.search || proxy.hash) throw new Error("Credential-bearing proxy URLs cannot be stored in daemon services."); }

 if (environment.MERMAIDE_SHELL_ARGS) { const args: unknown = JSON.parse(environment.MERMAIDE_SHELL_ARGS); if (!Array.isArray(args) || !args.every(value => typeof value === "string" && /^(?:-l|--login|--noprofile|--norc)$/.test(value))) throw new Error("Daemon shell arguments must be noncredential startup flags."); }
 for (const key of Object.keys(serviceStartupDefaults).filter(key => key !== "MERMAIDE_SHELL_ARGS")) if (environment[key] && !/^\d{1,7}$/.test(environment[key]!)) throw new Error("Daemon limits must be numeric settings.");
 for (const [key, value] of Object.entries(environment)) { if (!safeEnvironment.has(key) || value.length > 4096 || /[\0\r\n]/.test(value) || key === "MERMAIDE_KEYCHAIN" && value !== "memory" || key === "MERMAIDE_TEST" && value !== "1") throw new Error("Only noncredential service configuration is supported."); }
 return Plan.parse({ version: 1, platform: input.platform, home, workspace, dataDir, node: input.node, entry: [...input.entry], label, file: join(root, label + (input.platform === "darwin" ? ".plist" : ".service")), manifest: join(dataDir, "daemon", label + ".json"), environment });
}
const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const systemd = (value: string) => '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%") + '"';
export function renderService(plan: ServicePlan): string {
 return renderServiceUnit(plan);
}
function renderServiceUnit(plan: ServicePlan, legacyLinuxDirectory = false): string {
 const args = [plan.node, ...plan.entry, "daemon", "run", "--workspace", plan.workspace, "--data-dir", plan.dataDir];
 if (plan.platform === "darwin") return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xml(plan.label)}</string><key>ProgramArguments</key><array>${args.map(arg => `<string>${xml(arg)}</string>`).join("")}</array><key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer><key>WorkingDirectory</key><string>${xml(plan.workspace)}</string><key>EnvironmentVariables</key><dict>${Object.entries(plan.environment).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("")}</dict></dict></plist>\n`;
 // Unlike ExecStart=, WorkingDirectory= reads the path verbatim. Keep trailing
 // spaces and backslashes in the path away from the end of the unit file line.
 const directory = legacyLinuxDirectory ? systemd(plan.workspace) : plan.workspace.replace(/%/g, "%%") + "/.";
 return `[Unit]\nDescription=Mermaide workspace Core (--user)\n[Service]\nType=exec\nExecStart=${args.map(value => systemd(value.replace(/\$/g, "$$$$"))).join(" ")}\nWorkingDirectory=${directory}\n${Object.entries(plan.environment).map(([key, value]) => "Environment=" + systemd(key + "=" + value) + "\n").join("")}Restart=on-failure\nRestartSec=10\nTimeoutStopSec=30\nUMask=0077\n[Install]\nWantedBy=default.target\n`;
}
function manifestPath(input: Pick<ServiceInput, "workspace" | "dataDir">): string { return join(canonicalDataDir(input.dataDir), "daemon", "io.mermaide.core." + digest(canonicalDataDir(input.dataDir) + "\0" + realpathSync(input.workspace)).slice(0,32) + ".json"); }
export function readInstallation(input: Pick<ServiceInput, "workspace" | "dataDir">, options: { allowMissingUnit?: boolean } = {}): ServicePlan | undefined {
 const manifest = manifestPath(input);
 try { lstatSync(dirname(manifest)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
 try { privateEntry(canonicalDataDir(input.dataDir), true); privateEntry(dirname(manifest), true); const record = Plan.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }).parse(JSON.parse(readPrivate(manifest))); const { sha256, ...plan } = record; const expected = servicePlan(plan); if (JSON.stringify(expected) !== JSON.stringify(plan) || manifest !== plan.manifest || realpathSync(input.workspace) !== plan.workspace || canonicalDataDir(input.dataDir) !== plan.dataDir) throw new Error("Daemon installation identity or contents changed.");
 const currentUnit = renderService(plan);
 // Old Linux units have an invalid quoted WorkingDirectory. Check their exact bytes only during uninstall.
 const expectedUnit = digest(currentUnit) !== sha256 && options.allowMissingUnit && plan.platform === "linux" ? renderServiceUnit(plan, true) : currentUnit;
 if (digest(expectedUnit) !== sha256) throw new Error("Daemon installation identity or contents changed.");
 const unit = (() => { try { return readPrivate(plan.file); } catch (error) { if (options.allowMissingUnit && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } })();
 if (unit !== undefined && unit !== expectedUnit) throw new Error("Daemon service contents changed."); return plan; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { try { lstatSync(manifest); } catch (absent) { if ((absent as NodeJS.ErrnoException).code === "ENOENT") return undefined; } } throw error; }
}
export function installService(input: ServiceInput): ServicePlan {
 const plan = servicePlan(input); privateDirectory(plan.dataDir); privateDirectory(dirname(plan.manifest));
 const existing = readInstallation(plan); if (existing) { if (JSON.stringify(existing) !== JSON.stringify(plan)) throw new Error("Uninstall the existing daemon before changing its launch configuration."); return existing; }
 privateDirectory(dirname(plan.file), true); const unit = renderService(plan);
 writeFileSync(plan.file, unit, { flag: "wx", mode: 0o600 });
 try { writeFileSync(plan.manifest, JSON.stringify({ ...plan, sha256: digest(unit) }) + "\n", { flag: "wx", mode: 0o600 }); }
 catch (error) { if (readPrivate(plan.file) === unit) unlinkSync(plan.file); throw error; }
 return plan;
}
export function removeInstallation(plan: ServicePlan): void {
 const existing = readInstallation(plan, { allowMissingUnit: true }); if (!existing) return;
 if (JSON.stringify(existing) !== JSON.stringify(plan)) throw new Error("Daemon installation changed; refusing removal.");
 setServiceStopped(plan, false); try { unlinkSync(plan.file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } unlinkSync(plan.manifest);
}

export function serviceStopped(plan: ServicePlan): boolean {
 try { if (readPrivate(plan.manifest + ".stopped") !== "stopped\n") throw new Error("Daemon stop state changed."); return true; }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export function setServiceStopped(plan: ServicePlan, stopped: boolean): void {
 const present = serviceStopped(plan);
 if (stopped && !present) writeFileSync(plan.manifest + ".stopped", "stopped\n", { flag: "wx", mode: 0o600 });
 else if (!stopped && present) unlinkSync(plan.manifest + ".stopped");
}

export function serviceEnvironment(source: NodeJS.ProcessEnv, home: string): Record<string,string> {
 const result: Record<string,string> = { ...serviceStartupDefaults, HOME: home, HTTP_PROXY: source.HTTP_PROXY ?? source.http_proxy ?? "", HTTPS_PROXY: source.HTTPS_PROXY ?? source.https_proxy ?? "", NO_PROXY: source.NO_PROXY ?? source.no_proxy ?? "" };
 for (const key of ["SHELL", "MERMAIDE_SHELL", "MERMAIDE_DISPLAY_LANGUAGE", "MERMAIDE_REPLY_LANGUAGE", "MERMAIDE_DEFAULT_MODEL", ...Object.keys(serviceStartupDefaults), "MERMAIDE_CONFIG_DIR", "MERMAIDE_MODELS_FILE", "MERMAIDE_LOCAL_ONLY", "MERMAIDE_LOCAL_ONLY_ALLOW", "MERMAIDE_CA_FILES", "NODE_EXTRA_CA_CERTS"]) if (source[key]) result[key] = source[key]!;
 result.SHELL ??= source.SHELL || (() => { try { return userInfo().shell || "/bin/sh"; } catch { return "/bin/sh"; } })();
 result.MERMAIDE_SHELL ??= result.SHELL;
 result.MERMAIDE_DISPLAY_LANGUAGE ??= Intl.DateTimeFormat().resolvedOptions().locale;
 if (source.MERMAIDE_TEST === "1") { result.MERMAIDE_TEST = "1"; result.MERMAIDE_KEYCHAIN = "memory"; if (source.MERMAIDE_KEYCHAIN_PROBE) result.MERMAIDE_KEYCHAIN_PROBE = source.MERMAIDE_KEYCHAIN_PROBE; if (source.MERMAIDE_COMPANION_LOOPBACK === "1") result.MERMAIDE_COMPANION_LOOPBACK = "1"; }
 return result;
}
