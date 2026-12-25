import { createRequire } from "node:module";
import { closeSync, lstatSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

type NativePrivacy = {
  verifyPath(path: string, directory: boolean, privateOnly: boolean): void;
  createDirectory(path: string): void;
  replaceReadonlyFile(source: string, target: string): void;
  startBroker(name: string, requestSuffix: string, replySuffix: string): unknown;
  closeBroker(handle: unknown): void;
  createCancellation(): unknown;
  cancel(cancellation: unknown): void;
  request(name: string, pid: number, frame: string, cancellation?: unknown): Promise<string>;
};
const bindingName = "@mermaide/windows-private/windows-private.node";
let loaded: NativePrivacy | undefined;
// Optional test-only startup diagnostics. Each operation still reads the actual ACL.
const startupTiming = process.platform === "win32" && process.env.MERMAIDE_TEST === "1" && process.env.MERMAIDE_STARTUP_ACL_TRACE === "1"
  ? { verifiedPaths: 0, verificationMs: 0, createdDirectories: 0, creationMs: 0 } : undefined;
export function windowsStartupAclTiming() { return startupTiming; }

/** Native output is built from reviewed source, or loaded from the bundled Core layout.
 * Missing or incompatible binaries fail closed. Only Windows calls this function. */
export function windowsPrivacy(): NativePrivacy {
  if (process.platform !== "win32") throw new Error("Windows private storage is unavailable on this platform.");
  if (!loaded) {
    const require = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
    try { loaded = require(bindingName) as NativePrivacy; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
      // The native extension host is under resources/app/extensions; the Core is its sibling.
      const file = join(dirname(process.execPath), "resources", "app", "core", "node_modules", bindingName);
      try { loaded = require(file) as NativePrivacy; }
      catch { throw new Error("The verified Windows private storage binding is unavailable."); }
    }
  }
  return loaded;
}

/** The native verifier uses the opened object's owner, DACL and file identity.
 * Retain the ordinary file/type check, including its ENOENT behavior, at the caller boundary. */
export function verifyWindowsPrivatePath(path: string, directory: boolean, privateOnly = true): void {
  const began = startupTiming ? performance.now() : 0;
  try {
    const before = lstatSync(path, { bigint: true });
    if (before.isSymbolicLink() || (directory ? !before.isDirectory() : !before.isFile() || before.nlink !== 1n)) throw new Error("Windows private storage requires an unlinked ordinary file or directory.");
    windowsPrivacy().verifyPath(resolve(path), directory, privateOnly);
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.isSymbolicLink()) throw new Error("Windows private storage identity changed during ACL verification.");
  } finally {
    if (startupTiming) { startupTiming.verifiedPaths++; startupTiming.verificationMs += performance.now() - began; }
  }
}

/** New directories use an explicit inheritable private ACL. Existing user ACLs
 * are verified without rewriting them. No private data is written into an unsafe root. */
export function ensureWindowsPrivateDirectory(path: string): void {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try { lstatSync(current); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) throw new Error("Windows private storage parent is missing.");
    current = parent;
  }
  if (missing.length === 0) { verifyWindowsPrivatePath(current, true); return; }
  verifyWindowsPrivatePath(current, true, false);
  for (const directory of missing) {
    const began = startupTiming ? performance.now() : 0;
    windowsPrivacy().createDirectory(directory);
    if (startupTiming) { startupTiming.createdDirectories++; startupTiming.creationMs += performance.now() - began; }
  }
  verifyWindowsPrivatePath(path, true);
}

export function verifyExistingWindowsPrivateFile(path: string): boolean {
  try { lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  verifyWindowsPrivatePath(dirname(resolve(path)), true, false);
  try { verifyWindowsPrivatePath(path, false); return true; }
  catch (error) {
    // SQLite auxiliary files can disappear while another private connection closes.
    try { lstatSync(path); }
    catch (current) { if ((current as NodeJS.ErrnoException).code === "ENOENT") return false; throw current; }
    throw error;
  }
}

/** Create an empty file exclusively, verify the inherited ACL, then write private bytes. */
export function writeWindowsPrivateFile(path: string, content: Buffer | string): void {
  verifyWindowsPrivatePath(dirname(resolve(path)), true, false);
  const fd = openSync(path, "wx", 0o600);
  try {
    verifyWindowsPrivatePath(path, false);
    writeFileSync(fd, content);
  } catch (error) {
    closeSync(fd); rmSync(path, { force: true }); throw error;
  }
  closeSync(fd);
}

export function replaceWindowsPrivateFile(path: string, content: Buffer | string): void {
  ensureWindowsPrivateDirectory(dirname(path));
  verifyExistingWindowsPrivateFile(path);
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeWindowsPrivateFile(temporary, content);
  try {
    renameSync(temporary, path);
    verifyWindowsPrivatePath(path, false);
  } finally { rmSync(temporary, { force: true }); }
}
