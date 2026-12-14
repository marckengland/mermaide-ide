import { randomBytes } from "node:crypto";
import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { SessionId, TurnId } from "@mermaide/protocol";
import { privateEntry, readPrivate } from "../daemon/service.ts";

export const SurfaceKind = z.enum(["slack", "discord", "telegram"]);
export type SurfaceKind = z.infer<typeof SurfaceKind>;
export const SurfaceCredentialRef = z.string().regex(/^messaging:[a-zA-Z0-9:_-]{1,150}$/);
const reference = SurfaceCredentialRef;
const user = z.string().regex(/^(?:[UW][A-Z0-9]{5,30}|[1-9][0-9]{0,24})$/);
const fields = { kind: SurfaceKind, users: z.array(user).min(1).max(20), tokenRef: reference, appTokenRef: reference.optional() };
const valid = (p: { kind: SurfaceKind; users: string[]; appTokenRef?: string | undefined }) => new Set(p.users).size === p.users.length && p.users.every(id => p.kind === "slack" ? /^[UW]/.test(id) : /^\d+$/.test(id)) && (p.kind === "slack" ? !!p.appTokenRef : !p.appTokenRef);
export const SurfaceConfig = z.object({ ...fields, id: z.string().regex(/^[a-f0-9]{32}$/) }).strict().refine(valid);
export type SurfaceConfig = z.infer<typeof SurfaceConfig>;
export const SurfaceSetup = z.object({ ...fields, disclose: z.literal(true) }).strict().refine(valid);
const Config = z.object({ version: z.literal(1), providers: z.array(SurfaceConfig).max(3) }).strict().refine(c => new Set(c.providers.map(p => p.kind)).size === c.providers.length);
const Binding = z.object({ config: z.string().regex(/^[a-f0-9]{32}$/), authority: z.string().regex(/^[a-f0-9]{64}$/), user, room: z.string().regex(/^[a-zA-Z0-9_-]{1,50}$/), session: SessionId.nullable(), turn: TurnId.nullable(), operation: z.string().regex(/^surface-[a-f0-9]{64}$/).nullable(), delivered: TurnId.nullable() }).strict();
export type SurfaceBinding = z.infer<typeof Binding>;
const State = z.object({ version: z.literal(1), bindings: z.array(Binding).max(60), events: z.array(z.object({ key: z.string().regex(/^[a-f0-9]{64}$/), at: z.number().int().nonnegative() }).strict()).max(200), telegramOffset: z.number().int().nonnegative(), telegramAuthority: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict();
export type SurfaceState = z.infer<typeof State>;
const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

/** Private machine-local consent and ID receipts, never workspace configuration or transcripts. */
export class SurfaceStore {
  readonly directory: string;
  readonly configFile: string;
  readonly stateFile: string;
  constructor(dataDir: string, workspaceHash: string) {
    if (!/^[a-f0-9]{32,64}$/.test(workspaceHash)) throw new Error("Invalid workspace identity.");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 }); privateEntry(dataDir, true);
    if (realpathSync(dataDir) !== resolve(dataDir)) throw new Error("Messaging paths cannot contain links.");
    this.directory = join(dataDir, "surfaces"); mkdirSync(this.directory, { mode: 0o700, recursive: true }); this.#directory();
    this.configFile = join(this.directory, workspaceHash + ".json"); this.stateFile = join(this.directory, workspaceHash + ".state.json");
  }
  #directory() { privateEntry(this.directory, true); if (realpathSync(this.directory) !== resolve(this.directory)) throw new Error("Messaging directory changed."); }
  #read(file: string): unknown | undefined { this.#directory(); try { return JSON.parse(readPrivate(file)); } catch (e) { if (absent(e)) return undefined; throw new Error("Messaging metadata is unsafe or invalid."); } }
  #write(file: string, value: unknown) {
    this.#directory(); const body = JSON.stringify(value) + "\n"; if (Buffer.byteLength(body) > 60_000) throw new Error("Messaging metadata is full.");
    const before = (() => { try { privateEntry(file, false); return lstatSync(file); } catch (e) { if (absent(e)) return undefined; throw e; } })();
    const temp = file + "." + randomBytes(16).toString("hex");
    try {
      writeFileSync(temp, body, { flag: "wx", mode: 0o600, flush: true }); this.#directory();
      const now = (() => { try { return lstatSync(file); } catch (e) { if (absent(e)) return undefined; throw e; } })();
      if (before?.ino !== now?.ino || before?.dev !== now?.dev) throw new Error("Messaging metadata changed concurrently.");
      renameSync(temp, file); const fd = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); try { fsyncSync(fd); } finally { closeSync(fd); }
    } finally { try { unlinkSync(temp); } catch (e) { if (!absent(e)) throw e; } }
  }
  config(): SurfaceConfig[] { const input = this.#read(this.configFile); return input === undefined ? [] : Config.parse(input).providers; }
  configure(input: unknown): SurfaceConfig {
    const { disclose: _, ...setup } = SurfaceSetup.parse(input), current = this.config();
    const next = SurfaceConfig.parse({ ...setup, id: randomBytes(16).toString("hex") });
    this.#write(this.configFile, { version: 1, providers: [...current.filter(p => p.kind !== next.kind), next] }); return next;
  }
  disable(kind: SurfaceKind) { this.#write(this.configFile, { version: 1, providers: this.config().filter(p => p.kind !== kind) }); }
  current(config: SurfaceConfig): boolean { try { return this.config().some(p => p.id === config.id && JSON.stringify(p) === JSON.stringify(config)); } catch { return false; } }
  state(): SurfaceState { return State.parse(this.#read(this.stateFile) ?? { version: 1, bindings: [], events: [], telegramOffset: 0, telegramAuthority: null }); }
  save(state: SurfaceState) { this.#write(this.stateFile, State.parse(state)); }
}
