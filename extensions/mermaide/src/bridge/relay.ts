import { WebviewToHost, type ChatRequest, type CoreState, type EventEnvelope, type HostToWebview, type RouteId, type WebviewCallError, type WebviewCommand } from "@mermaide/protocol";

/** The part of a VS Code webview the relay needs. */
export interface WebviewPort {
  postMessage(message: HostToWebview): Thenable<boolean> | Promise<boolean> | boolean;
}

/** What a webview may do beyond receiving events. */
export interface WebviewGrant {
  /** Core routes it may call through the host. Nothing else reaches the Core. */
  readonly routes?: ReadonlySet<RouteId>;
  readonly call?: RelayHandlers["call"];
  readonly enrich?: (route:RouteId,value:unknown)=>Promise<unknown>;
  /** Whether it may ask to save a file (after the user picks where). */
  readonly saveFiles?: boolean;
  /** The chat store this view mirrors (chat views only). */
  readonly chat?: ChatEndpoint;
  /** Whether it may change local-only mode (the Privacy page): the host writes the settings, then the Core. */
  readonly network?: boolean;
  /** Fixed native Storage commands; dialogs choose paths and review exact candidates. */
  readonly storage?: boolean;
  readonly billing?: boolean;
}
/** Where a chat view's requests go: the extension host's one chat store. */
export interface ChatEndpoint {
  receive(port: WebviewPort, message: ChatRequest): void;
}

type CallResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError };

export interface RelayHandlers {
  /** Call a Core route with the host's client. */
  readonly call?: (route: RouteId, request: { readonly params?: Record<string, unknown> | undefined; readonly body?: unknown; readonly query?: Record<string, unknown> | undefined }) => Promise<CallResult>;
  /** Ask where to save `content`, write it, and return the path (null when the user cancels). */
  readonly save?: (filename: string, content: string) => Promise<CallResult>;
  readonly command?: (command: WebviewCommand) => void;
  /** Write the `mermaide.network` local-only settings and apply them to the Core. */
  readonly network?: (mode: { readonly localOnly: boolean; readonly allowHosts: readonly string[] }) => Promise<CallResult>;
  readonly onRejected?: (detail: string) => void;
}

interface Subscriber {
  readonly port: WebviewPort;
  readonly grant: WebviewGrant;
  events: ReadonlySet<string>;
}

const refused = (message: string): CallResult => ({ ok: false, error: { status: 403, code: "forbidden", message } });

/**
 * Relays Core events to the webviews that asked for them, and runs their requests with the
 * host's Core client, within what each webview was granted. Webview messages are untrusted
 * and parsed at the boundary; anything malformed or not granted is refused and reported.
 */
export class WebviewRelay {
  readonly #subscribers = new Map<WebviewPort, Subscriber>();
  #state: CoreState = { kind: "stopped" };
  readonly #handlers: RelayHandlers;

  constructor(handlers: RelayHandlers = {}) {
    this.#handlers = handlers;
  }

  /** Attach a webview with what it may do. Returns the function that detaches it. */
  attach(port: WebviewPort, grant: WebviewGrant = {}): () => void {
    this.#subscribers.set(port, { port, grant, events: new Set() });
    return () => this.#subscribers.delete(port);
  }

  /** Handle one message a webview sent. */
  receive(port: WebviewPort, raw: unknown): void {
    const subscriber = this.#subscribers.get(port);
    if (!subscriber) return;
    const parsed = WebviewToHost.safeParse(raw);
    if (!parsed.success) {
      this.#reject(parsed.error.issues.map((issue) => issue.message).join("; "));
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case "subscribe":
        subscriber.events = new Set(message.events);
        void port.postMessage({ type: "core.status", state: this.#state });
        break;
      case "unsubscribe":
        subscriber.events = new Set();
        break;
      case "core.status.get":
        void port.postMessage({ type: "core.status", state: this.#state });
        break;
      case "artifact.open":
        void port.postMessage({ type: "result", id: message.id, result: refused("Artifact navigation requires a chat view.") });
        break;
      case "crew.action":
      case "board.action":
        this.#reject("a non-board webview requested a native task action");
        void port.postMessage({ type: "result", id: message.id, result: refused("Native task actions require the Task Board panel.") });
        break;
      case "core.call": {
        const { id, route, request } = message;
        if (!subscriber.grant.routes?.has(route)) {
          this.#reject(`a webview called ${route}, which it isn't allowed to`);
          void port.postMessage({ type: "result", id, result: refused(`This view can't call ${route}.`) });
          break;
        }
        void this.#answer(port, id, async () => {const result=await ((subscriber.grant.call ?? this.#handlers.call)?.(route, request) ?? Promise.resolve(refused("The Core isn't connected.")));return result.ok&&subscriber.grant.enrich?{ok:true,value:await subscriber.grant.enrich(route,result.value)}:result;});
        break;
      }
      case "specMap.open":
        void port.postMessage({ type: "result", id: message.id, result: refused("Source navigation is only available in the Spec Map.") });
        break;
      case "file.save": {
        const { id, filename, content } = message;
        if (!subscriber.grant.saveFiles) {
          this.#reject("a webview asked to save a file, which it isn't allowed to");
          void port.postMessage({ type: "result", id, result: refused("This view can't save files.") });
          break;
        }
        void this.#answer(port, id, () => this.#handlers.save?.(filename, content) ?? Promise.resolve(refused("Saving isn't available.")));
        break;
      }
      case "command.run":
        if (message.command === "mermaide.billing.storeCredential" && !subscriber.grant.billing) { this.#reject("Billing credentials require the Usage panel"); break; }
        if (message.command.startsWith("mermaide.storage.") && !subscriber.grant.storage) { this.#reject("Storage commands are only available in the Storage panel"); break; }
        this.#handlers.command?.(message.command);
        break;
      case "network.set": {
        const { id, localOnly, allowHosts } = message;
        if (!subscriber.grant.network) {
          this.#reject("a webview asked to change local-only mode, which it isn't allowed to");
          void port.postMessage({ type: "result", id, result: refused("This view can't change local-only mode.") });
          break;
        }
        void this.#answer(port, id, () => this.#handlers.network?.({ localOnly, allowHosts }) ?? Promise.resolve(refused("Local-only mode can't be changed here.")));
        break;
      }
      case "chat.openLink":
      case "chat.sync":
      case "chat.select":
      case "chat.focus":
      case "chat.send":
      case "chat.pickReference":
      case "chat.newSession":
      case "chat.updateSession":
      case "chat.openInCli":
      case "chat.export":
      case "chat.answerAttention":
      case "chat.revert":
      case "chat.unrevert":
        if (!subscriber.grant.chat) {
          this.#reject(`a webview sent ${message.type}, which only chat views may`);
          if ("id" in message) void port.postMessage({ type: "result", id: message.id, result: refused("Only chat views can do this.") });
          break;
        }
        subscriber.grant.chat.receive(port, message);
        break;
      default: {
        const _exhaustive: never = message;
        return _exhaustive;
      }
    }
  }

  /** Run a request and post its result; a thrown error becomes an error result, never a lost reply. */
  async #answer(port: WebviewPort, id: string, run: () => Promise<CallResult>): Promise<void> {
    let result: CallResult;
    try {
      result = await run();
    } catch (error) {
      result = { ok: false, error: { status: 0, code: "internal", message: error instanceof Error ? error.message : String(error) } };
    }
    if (this.#subscribers.has(port)) void port.postMessage({ type: "result", id, result });
  }

  #reject(detail: string): void {
    this.#handlers.onRejected?.(detail);
  }

  setState(state: CoreState): void {
    this.#state = state;
    for (const { port } of this.#subscribers.values()) void port.postMessage({ type: "core.status", state });
  }

  publish(event: EventEnvelope): void {
    for (const { port, events } of this.#subscribers.values()) {
      if (events.has("*") || events.has(event.type)) void port.postMessage({ type: "core.event", event });
    }
  }

  contributionsChanged():void {for(const {port}of this.#subscribers.values())void port.postMessage({type:"extensions.changed"});}

  reset(): void {
    for (const { port, events } of this.#subscribers.values()) if (events.size > 0) void port.postMessage({ type: "core.reset" });
  }
}
