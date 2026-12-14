import { randomBytes } from "node:crypto";
import { constants, closeSync, fsyncSync, lstatSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { PutNetworkModeRequest, type NetworkMode } from "@mermaide/protocol";
import type { EgressPrivacy } from "@mermaide/egress";
import { privateEntry, readPrivate } from "./service.ts";
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export function readDaemonNetwork(file: string): NetworkMode | undefined {
 try { return PutNetworkModeRequest.parse(JSON.parse(readPrivate(file))); }
 catch (error) { if (absent(error)) { try { lstatSync(file); } catch (missing) { if (absent(missing)) return undefined; } } throw error; }
}
function save(file: string, mode: NetworkMode): void {
 const parent = dirname(file); privateEntry(parent, true); if (realpathSync(parent) !== resolve(parent)) throw new Error("Daemon policy directory changed.");
 const before = (() => { try { privateEntry(file, false); return lstatSync(file); } catch (error) { if (absent(error)) return undefined; throw error; } })();
 const temporary = file + "." + randomBytes(16).toString("hex") + ".pending";
 try {
  writeFileSync(temporary, JSON.stringify(mode) + "\n", { flag: "wx", mode: 0o600, flush: true });
  const current = (() => { try { return lstatSync(file); } catch (error) { if (absent(error)) return undefined; throw error; } })();
  if (current?.ino !== before?.ino || current?.dev !== before?.dev) throw new Error("Daemon policy changed concurrently.");
  renameSync(temporary, file);
  const directory = openSync(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY); try { fsyncSync(directory); } finally { closeSync(directory); }
 } finally { try { unlinkSync(temporary); } catch (error) { if (!absent(error)) throw error; } }
}
/** Both mutation and persistence are synchronous; no new request runs between them. */
export function daemonNetwork(base: EgressPrivacy, file: string): EgressPrivacy {
 return { ...base, setMode(request) {
  const previous = base.mode(), result = base.setMode(request);
  try { save(file, PutNetworkModeRequest.parse(result.mode)); return result; }
  catch (error) { base.setMode(previous); throw error; }
 } };
}
