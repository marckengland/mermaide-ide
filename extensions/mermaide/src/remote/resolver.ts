import { randomBytes } from "node:crypto";
import { connectRemoteCore, type RemoteCore } from "../../../../core/packages/cli/src/remote/client.ts";
import { RemoteTarget } from "../../../../core/packages/cli/src/remote/target.ts";

type Profile = Omit<RemoteTarget, "commit" | "buildId">;
interface Ports {
  commit: string; buildId: string;
  profiles: { get(id: string): unknown; put(id: string, target: Profile): Promise<void> };
  review(target: Profile): Promise<boolean>;
  open(authority: string, workspace: string): Promise<void>;
}
const prefix = "mermaide-ssh+";
export class RemoteResolver {
  readonly #ports: Ports;
  readonly #connections = new Map<string, RemoteCore>();
  readonly #pending = new Map<string, AbortController>();
  #disposed = false;
  constructor(ports: Ports) {
    if (!/^[a-f0-9]{40}$/.test(ports.commit) || !/^[a-f0-9]{64}$/.test(ports.buildId)) throw Error("This desktop has no pinned remote-server build.");
    this.#ports = ports;
  }
  async connect(input: Profile): Promise<string | undefined> {
    const { commit: _commit, buildId: _buildId, ...target } = RemoteTarget.parse({ ...input, commit: this.#ports.commit, buildId: this.#ports.buildId });
    if (!target.server) throw Error("A matching remote server installation is required.");
    if (this.#disposed || !await this.#ports.review(target) || this.#disposed) return;
    const id = randomBytes(16).toString("hex");
    await this.#ports.profiles.put(id, target);
    if (!this.#disposed) await this.#ports.open(prefix + id, target.workspace);
    return id;
  }
  async resolve(authority: string): Promise<{ host: string; port: number; connectionToken: string }> {
    if (this.#disposed || !/^mermaide-ssh\+[a-f0-9]{32}$/.test(authority)) throw Error("Unknown remote profile.");
    const stored = this.#ports.profiles.get(authority.slice(prefix.length));
    if (!stored || typeof stored !== "object") throw Error("Unknown remote profile.");
    const parsed = RemoteTarget.safeParse({ ...stored, commit: this.#ports.commit, buildId: this.#ports.buildId });
    if (!parsed.success || !parsed.data.server) throw Error("Invalid remote profile.");
    this.#pending.get(authority)?.abort();
    const controller = new AbortController();
    this.#pending.set(authority, controller);
    const previous = this.#connections.get(authority);
    this.#connections.delete(authority);
    await previous?.close();
    let core: RemoteCore | undefined;
    try {
      core = await connectRemoteCore(parsed.data, { signal: controller.signal });
      const server = core.ssh.handshake.server!;
      const port = await core.ssh.forward(server.port);
      if (controller.signal.aborted || this.#disposed) throw Error("Remote connection cancelled.");
      this.#connections.set(authority, core);
      return { host: "127.0.0.1", port, connectionToken: server.token };
    } catch {
      await core?.close();
      if (this.#pending.get(authority) === controller) this.#pending.delete(authority);
      throw Error("The remote workspace could not be connected. Check the daemon, matching server build and SSH known-host entry.");
    }
  }
  info(authority: string): { corePid: number; workspace: string } | undefined {
    const core = this.#connections.get(authority);
    return core ? { corePid: core.run.pid, workspace: core.run.workspace } : undefined;
  }
  async dispose(): Promise<void> {
    this.#disposed = true;
    for (const controller of this.#pending.values()) controller.abort();
    await Promise.all([...this.#connections.values()].map(core => core.close()));
    this.#pending.clear(); this.#connections.clear();
  }
}
