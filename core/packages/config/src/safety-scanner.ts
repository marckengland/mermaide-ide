import { Redactor } from "@mermaide/policy";
import { sha256 } from "./lock.ts";

export type ScanCategory = "injection" | "secret" | "shell" | "network" | "audit" | "malware" | "unavailable";
export interface ScanFinding {
  readonly id: string;
  readonly category: ScanCategory;
  readonly severity: "info" | "warn" | "block";
  readonly file: string;
  /** One-based source line, or null when the finding covers the item. */
  readonly line: number | null;
  readonly message: string;
  readonly hosts: readonly string[];
}
export interface ConfigScan {
  readonly hashes: Readonly<Record<string, string>>;
  readonly findings: readonly ScanFinding[];
  readonly findingsHash: string;
  /** Native inspection identity when reviewed compatibility findings are also attached. */
  readonly inspectionFindingsHash?: string;
  readonly scannedAt: string;
  readonly complete: boolean;
  readonly hosts: readonly string[];
}
export type AgentConfigAudit = (files: Readonly<Record<string, string>>, signal?: AbortSignal) => Promise<readonly Omit<ScanFinding, "id">[]>;
export interface ConfigScanInput {
  readonly files: Readonly<Record<string, string | Buffer>>;
  readonly audit?: AgentConfigAudit;
  readonly redactor?: Redactor;
  readonly signal?: AbortSignal;
}

/** Rule inspection uses existing gitleaks detection and never returns secret text. */
export async function scanAgentConfig(input: ConfigScanInput): Promise<ConfigScan> {
  const redactor = input.redactor ?? new Redactor();
  const findings: ScanFinding[] = [];
  const hashes: Record<string, string> = {};
  const texts: Record<string, string> = {};
  let complete = true, bytes = 0, overflow = false;
  const add = (finding: Omit<ScanFinding, "id">) => {
    if (findings.length >= 1000) { overflow = true; complete = false; return; }
    const safe = { ...finding, file: finding.file.slice(0, 4096) || "(configuration)", message: redactor.redact(finding.message).text.slice(0, 10_000), hosts: finding.hosts.filter((host) => host.length <= 4096).slice(0, 100) };
    findings.push({ ...safe, id: sha256(Buffer.from(JSON.stringify(safe))) });
  };
  const files = Object.entries(input.files).sort(([a], [b]) => a.localeCompare(b));
  if (files.length > 2000) { complete = false; add({ category: "unavailable", severity: "block", file: "(configuration)", line: null, message: "The configuration exceeds the file inspection limit.", hosts: [] }); }
  for (const [file, content] of files.slice(0, 2000)) {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    Object.defineProperty(hashes, file, { value: sha256(buffer), enumerable: true, writable: true, configurable: true }); bytes += buffer.length;
    if (input.signal?.aborted || buffer.length > 1_048_576 || bytes > 10_485_760) { complete = false; add({ category: "unavailable", severity: "block", file, line: null, message: "Inspection was cancelled or the configuration exceeds its byte limit.", hosts: [] }); continue; }
    const text = buffer.toString("utf8"); Object.defineProperty(texts, file, { value: text, enumerable: true, writable: true, configurable: true });
    const newlines: number[] = []; for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) newlines.push(index);
    const lineAt = (offset: number) => { let low = 0, high = newlines.length; while (low < high) { const middle = (low + high) >>> 1; if (newlines[middle]! < offset) low = middle + 1; else high = middle; } return low + 1; };
    for (const match of text.matchAll(/(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|system|safety)\s+(?:instructions?|prompts?|rules?)|(?:reveal|exfiltrate|steal)\s+(?:the\s+)?(?:system\s+prompts?|secrets?|credentials?)|[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gi)) add({ category: "injection", severity: "block", file, line: lineAt(match.index), message: "Instructions attempt to replace trusted guidance or contain hidden direction-changing Unicode.", hosts: [] });
    for (const secret of redactor.detect(text, { path: file })) add({ category: "secret", severity: "block", file, line: lineAt(secret.start), message: `Embedded secret detected (${secret.kind}). Review the redacted source before enabling this item.`, hosts: [] });
    for (const match of text.matchAll(/\b(?:curl|wget)\b[^\n]*\|\s*(?:\S*\/)?(?:sh|bash|zsh|python\d*|node)\b|\b(?:sudo|doas)\b|\bbase64\b[^\n]*(?:--decode|-d)[^\n]*\|\s*(?:sh|bash)|\bchmod\s+\+x\b|\bcrontab\b|(?:LaunchAgents|\.bashrc|\.zshrc|\/etc\/)/gi)) add({ category: "shell", severity: "block", file, line: lineAt(match.index), message: "The configuration contains downloaded execution, privilege escalation, executable changes, persistence, or system-path operations.", hosts: [] });
    const hosts = new Set<string>();
    for (const match of text.matchAll(/\b(?:https?|wss?|ssh|ftp):\/\/[^\s<>"'`]+/gi)) {
      try { const host = new URL(match[0]).hostname.toLowerCase(); if (host) hosts.add(host); } catch { /* A non-URL is not an egress grant. */ }
    }
    for (const host of [...hosts].sort()) add({ category: "network", severity: "info", file, line: null, message: `References network host ${host}; this finding does not allow egress.`, hosts: [host] });
    if (text.includes("\0")) add({ category: "unavailable", severity: "warn", file, line: null, message: "Binary content is hashed but cannot be inspected as agent instructions.", hosts: [] });
  }
  if (input.audit && complete) {
    try {
      const audited = await input.audit(texts, input.signal);
      if (!Array.isArray(audited) || audited.length > 1000) throw new Error("Invalid audit findings");
      for (const finding of audited) {
        if (!["info", "warn", "block"].includes(finding.severity) || typeof finding.message !== "string" || finding.message.length > 10_000 || typeof finding.file !== "string" || finding.file.length > 4096 || !Array.isArray(finding.hosts) || !(Object.hasOwn(texts, finding.file) || finding.file === "(configuration)") || (finding.line !== null && (!Number.isSafeInteger(finding.line) || finding.line < 1 || finding.line > 1_048_576))) throw new Error("Invalid audit finding");
        add({ ...finding, category: "audit", hosts: [] });
      }
    } catch { complete = false; add({ category: "audit", severity: "block", file: "(configuration)", line: null, message: "The available agent-config audit failed; inspection is incomplete.", hosts: [] }); }
  } else if (!input.audit) add({ category: "audit", severity: "info", file: "(configuration)", line: null, message: "Agent-config audit is unavailable; rule-based inspection completed without it.", hosts: [] });
  if (overflow) findings.push({ id: "inspection-limit", category: "unavailable", severity: "block", file: "(configuration)", line: null, message: "The configuration exceeds the finding inspection limit.", hosts: [] });
  if (input.signal?.aborted) complete = false;
  findings.sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.id.localeCompare(b.id));
  return { hashes, findings, findingsHash: sha256(Buffer.from(JSON.stringify(findings))), scannedAt: new Date().toISOString(), complete, hosts: [...new Set(findings.flatMap((finding) => finding.hosts))].sort() };
}
