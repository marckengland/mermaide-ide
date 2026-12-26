import { chmodSync, closeSync, openSync, readFileSync, statSync } from "node:fs";
import { replaceWindowsReviewedFile, verifyWindowsPrivatePath, windowsPrivacy } from "../../src/windows-privacy.ts";

/** Windows cannot set execute intent with chmod. Only owner rights are
 * portable to a protected reviewed file, even for a POSIX 0751 source. */
export function setReviewedFixtureMode(file: string, mode: number): void {
  if (process.platform !== "win32") return chmodSync(file, mode);
  replaceWindowsReviewedFile(file, readFileSync(file), mode & 0o700);
}

export function reviewedFixtureMode(file: string): number {
  if (process.platform !== "win32") return statSync(file).mode & 0o777;
  verifyWindowsPrivatePath(file, false);
  const fd = openSync(file, "r");
  try { return windowsPrivacy().reviewedMode(fd); }
  finally { closeSync(fd); }
}
