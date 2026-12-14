import { SandboxStatus, type RouteId, type SandboxOffReason, type WebviewCallError } from "@mermaide/protocol";

/** Where "Sandbox: off" links to (R10.10). */
export const SANDBOX_SETUP_URL = "https://github.com/marckengland/mermaide-ide/blob/main/docs/sandbox.md";

type Translate = (message: string, ...args: (string | number)[]) => string;
type Call = (route: RouteId, request: unknown) => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError }>;

/** The sentence for each reason, localized. */
export function sandboxReason(reason: SandboxOffReason, t: Translate): string {
  switch (reason) {
    case "disabled":
      return t("The sandbox is turned off (MERMAIDE_SANDBOX=off).");
    case "windows":
      return t("Windows has no Mermaide sandbox yet.");
    case "platform_unsupported":
      return t("This operating system has no Mermaide sandbox.");
    case "arch_unsupported":
      return t("The Linux sandbox supports x86_64 and arm64 only.");
    case "sandbox_exec_missing":
      return t("macOS's sandbox-exec wasn't found at /usr/bin/sandbox-exec.");
    case "sandbox_exec_failed":
      return t("macOS's sandbox-exec couldn't apply a profile. Is Mermaide already running inside a sandbox?");
    case "bwrap_missing":
      return t("bubblewrap (bwrap) isn't installed.");
    case "bwrap_failed":
      return t("bubblewrap couldn't create its namespaces. Unprivileged user namespaces may be turned off.");
    default: {
      const _exhaustive: never = reason;
      return String(_exhaustive);
    }
  }
}

export interface SandboxBadge {
  /** Shown only when the Core reports the sandbox as off. */
  readonly visible: boolean;
  readonly text: string;
  readonly tooltip: string;
  readonly label: string;
}

/** The "Sandbox: off" status-bar item for a status, hidden while the sandbox is on or the status is unknown. */
export function describeSandbox(status: SandboxStatus | undefined, t: Translate): SandboxBadge {
  if (!status || status.available) return { visible: false, text: "", tooltip: "", label: "" };
  const reason = status.reason ? sandboxReason(status.reason, t) : t("The OS sandbox isn't available.");
  const lines = [reason, t("Commands run without the OS sandbox. Hard floors and approval prompts still apply."), t("Click for setup instructions.")];
  if (status.detail) lines.splice(1, 0, status.detail);
  const text = t("Sandbox: off");
  return { visible: true, text: `$(shield) ${text}`, tooltip: lines.join("\n"), label: `${text}. ${reason}` };
}

/** Ask the Core; an error or a malformed answer counts as unknown. */
export async function fetchSandboxStatus(call: Call): Promise<SandboxStatus | undefined> {
  const answer = await call("getSandboxStatus", {});
  if (!answer.ok) return undefined;
  const parsed = SandboxStatus.safeParse(answer.value);
  return parsed.success ? parsed.data : undefined;
}
