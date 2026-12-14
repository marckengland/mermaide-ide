import { realpathSync } from "node:fs";
/** A remote window must never substitute a local/scratch workspace for its reviewed target. */
export function assertRemoteWorkspace(workspace: string, remoteName: string | undefined, expected: string | undefined): void {
  if (remoteName !== "mermaide-ssh") return;
  if (!expected || realpathSync(workspace) !== realpathSync(expected)) throw Error("The remote workspace does not match the approved SSH connection.");
}
