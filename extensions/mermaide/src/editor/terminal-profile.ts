/** VS Code configuration supplies argv data; this helper never evaluates shell text. */
export function terminalProfileEnv(options: {
  readonly platform: NodeJS.Platform;
  readonly defaultProfile?: unknown;
  readonly detectedShell?: string;
  readonly profiles?: unknown;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly exists?: (file: string) => boolean;
  readonly timeoutSec?: unknown;
  readonly maxRewriteTokens?: unknown;
}): { MERMAIDE_SHELL: string; MERMAIDE_SHELL_ARGS: string; MERMAIDE_SHELL_TIMEOUT_SEC: string; MERMAIDE_MAX_REWRITE_TOKENS: string } {
  const integer = (value: unknown, fallback: number, maximum: number) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= maximum ? value : fallback;
  const profiles = typeof options.profiles === "object" && options.profiles !== null ? options.profiles as Record<string, unknown> : {};
  const raw = typeof options.defaultProfile === "string" && Object.hasOwn(profiles, options.defaultProfile) ? profiles[options.defaultProfile] : undefined;
  const profile = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
  const environment = (name: string) => options.env[name] ?? (options.platform === "win32" ? Object.entries(options.env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] : undefined);
  const expand = (value: string) => value.replace(/\$\{env:([^}]+)\}/g, (match, name: string) => environment(name) ?? match);
  const candidates = typeof profile.path === "string" ? [profile.path] : Array.isArray(profile.path) ? profile.path.filter((entry): entry is string => typeof entry === "string") : [];
  const selected = candidates.map(expand).find((file) => file.length > 0 && file.length <= 4096 && !file.includes("\0") && !file.includes("${") && (options.exists?.(file) ?? true));
  const detected = options.detectedShell && options.detectedShell.length <= 4096 && !options.detectedShell.includes("\0") ? options.detectedShell : undefined;
  const shell = selected ?? detected ?? (options.platform === "win32" ? environment("COMSPEC") : environment("SHELL")) ?? "";
  const args = (selected || detected && typeof profile.source === "string") && Array.isArray(profile.args) && profile.args.length <= 64 && profile.args.every((value) => typeof value === "string" && value.length <= 4096 && !value.includes("\0")) ? profile.args : [];
  return { MERMAIDE_SHELL: shell, MERMAIDE_SHELL_ARGS: JSON.stringify(args), MERMAIDE_SHELL_TIMEOUT_SEC: String(integer(options.timeoutSec, 120, 600)), MERMAIDE_MAX_REWRITE_TOKENS: String(integer(options.maxRewriteTokens, 10000, 1000000)) };
}
