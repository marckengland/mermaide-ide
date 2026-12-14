import { createHash, timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import { z } from "zod";
import { MAX_FRAME_BYTES } from "@mermaide/companion";

const token = z.string().regex(/^[a-f0-9]{64}$/);
const params = z.object({ routeId: token }).strict();
const registration = z.discriminatedUnion("platform", [
  z.object({ platform: z.literal("apns"), token: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ platform: z.literal("fcm"), token: z.string().min(20).max(4096).regex(/^[a-zA-Z0-9_:.-]+$/) }).strict(),
]);
export type PushRegistration = z.infer<typeof registration>;
export type Wakeup = { routeId: string; registration: PushRegistration; kind: "attention" | "failure" };
export interface RelayOptions {
  now?: () => number;
  maxRoutes?: number;
  maxQueuedBytes?: number;
  maxTotalQueuedBytes?: number;
  sendWakeup?: (wakeup: Wakeup, signal: AbortSignal) => Promise<void>;
}

type Role = "core" | "phone";
type Batch = { packets: unknown[] };
type Queue = { packets: unknown[]; bytes: number; pending?: (batch: Batch | null) => void };
type Route = { coreHash: Buffer; phoneHash: Buffer; expiresAt: number; core: Queue; phone: Queue; registration?: PushRegistration; lastWakeup: number };
const digest = (value: string) => createHash("sha256").update(value).digest();

/** The relay never receives endpoint encryption keys or interprets session payloads. */
export function createRelay(options: RelayOptions = {}) {
  const now = options.now ?? Date.now;
  const limits = z.object({ maxRoutes: z.number().int().min(1).max(10_000), maxQueuedBytes: z.number().int().min(1).max(4 * 1024 * 1024), maxTotalQueuedBytes: z.number().int().min(1).max(256 * 1024 * 1024) }).parse({
    maxRoutes: options.maxRoutes ?? 256, maxQueuedBytes: options.maxQueuedBytes ?? 256 * 1024, maxTotalQueuedBytes: options.maxTotalQueuedBytes ?? 8 * 1024 * 1024,
  });
  const app = Fastify({ logger: false, bodyLimit: MAX_FRAME_BYTES + 1024, requestTimeout: 30_000, connectionTimeout: 35_000 });
  const routes = new Map<string, Route>(), rates = new Map<string, { start: number; requests: number; creates: number }>();
  let queuedBytes = 0, activePushes = 0, closing = false;

  function drop(id: string, route: Route): void {
    routes.delete(id); queuedBytes -= route.core.bytes + route.phone.bytes;
    route.core.pending?.(null); route.phone.pending?.(null);
    route.coreHash.fill(0); route.phoneHash.fill(0);
  }
  function expire(): void {
    const time = now();
    for (const [id, route] of routes) if (route.expiresAt <= time) drop(id, route);
    for (const [ip, rate] of rates) if (rate.start + 60_000 <= time) rates.delete(ip);
  }
  const timer = setInterval(expire, 30_000); timer.unref();
  app.addHook("preClose", async () => { closing = true; clearInterval(timer); for (const [id, route] of routes) drop(id, route); rates.clear(); });
  app.addHook("onRequest", async (request, reply) => {
    expire();
    if (closing) return reply.code(503).send({ error: "Relay is closing." });
    let rate = rates.get(request.ip);
    if (!rate) {
      if (rates.size >= 4096) return reply.code(429).send({ error: "Relay capacity reached." });
      rate = { start: now(), requests: 0, creates: 0 }; rates.set(request.ip, rate);
    }
    if (++rate.requests > 1000 || (request.method === "POST" && request.url === "/v1/routes" && ++rate.creates > 20)) return reply.code(429).send({ error: "Relay request limit reached." });
  });
  app.setErrorHandler((error, _request, reply) => {
    const tooLarge = error instanceof Error && "statusCode" in error && error.statusCode === 413;
    void reply.code(tooLarge ? 413 : 400).send({ error: tooLarge ? "Frame is too large." : "Invalid relay request." });
  });

  function owner(request: FastifyRequest): { routeId: string; route: Route; role: Role } | number {
    const parsed = params.safeParse(request.params);
    if (!parsed.success) return 404;
    const route = routes.get(parsed.data.routeId);
    if (!route) return 404;
    const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? "");
    if (!match) return 403;
    const hash = digest(match[1]!);
    const core = timingSafeEqual(hash, route.coreHash), phone = timingSafeEqual(hash, route.phoneHash); hash.fill(0);
    if (!core && !phone) return 403;
    route.expiresAt = now() + 120_000;
    return { routeId: parsed.data.routeId, route, role: core ? "core" : "phone" };
  }
  function take(queue: Queue): Batch {
    const packets = queue.packets; queuedBytes -= queue.bytes; queue.packets = []; queue.bytes = 0;
    return { packets };
  }

  app.post("/v1/routes", async (request, reply) => {
    const input = z.object({ routeId: token, coreToken: token, phoneToken: token }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid route registration." });
    const { routeId, coreToken, phoneToken } = input.data;
    if (coreToken === phoneToken || coreToken === routeId || phoneToken === routeId) return reply.code(400).send({ error: "Routing credentials must be distinct." });
    const existing = routes.get(routeId), hash = digest(coreToken);
    if (existing && !timingSafeEqual(hash, existing.coreHash)) { hash.fill(0); return reply.code(409).send({ error: "Route already exists." }); }
    if (!existing && routes.size >= limits.maxRoutes) { hash.fill(0); return reply.code(429).send({ error: "Relay capacity reached." }); }
    if (existing) drop(routeId, existing);
    routes.set(routeId, { coreHash: hash, phoneHash: digest(phoneToken), expiresAt: now() + 120_000, core: { packets: [], bytes: 0 }, phone: { packets: [], bytes: 0 }, lastWakeup: -Infinity });
    return reply.code(201).send({ routeId });
  });

  app.delete("/v1/routes/:routeId", async (request, reply) => {
    const access = owner(request);
    if (typeof access === "number") return reply.code(access).send({ error: "Route unavailable." });
    if (access.role !== "core") return reply.code(403).send({ error: "Route unavailable." });
    drop(access.routeId, access.route); return reply.code(204).send();
  });

  app.get("/v1/routes/:routeId/frames", async (request, reply) => {
    const access = owner(request);
    if (typeof access === "number") return reply.code(access).send({ error: "Route unavailable." });
    const query = z.object({ waitMs: z.coerce.number().int().min(0).max(25_000).default(0) }).strict().safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: "Invalid poll." });
    const queue = access.route[access.role];
    if (queue.pending) return reply.code(409).send({ error: "A poll is already pending." });
    if (queue.packets.length || !query.data.waitMs) return take(queue);
    const batch = await new Promise<Batch | null>(resolve => {
      const finish = (value: Batch | null) => { clearTimeout(timeout); reply.raw.off("close", cancelled); delete queue.pending; resolve(value); };
      const cancelled = () => finish({ packets: [] });
      const timeout = setTimeout(() => finish({ packets: [] }), query.data.waitMs); timeout.unref();
      queue.pending = finish; reply.raw.once("close", cancelled);
    });
    if (batch === null) return reply.code(404).send({ error: "Route unavailable." });
    return batch;
  });

  app.put("/v1/routes/:routeId/push", async (request, reply) => {
    const access = owner(request);
    if (typeof access === "number") return reply.code(access).send({ error: "Route unavailable." });
    if (access.role !== "phone") return reply.code(403).send({ error: "Route unavailable." });
    const parsed = registration.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid device registration." });
    access.route.registration = parsed.data; return reply.code(204).send();
  });

  async function wakeup(routeId: string, route: Route, kind: Wakeup["kind"]): Promise<string> {
    if (!route.registration || !options.sendWakeup) return "unconfigured";
    if (route.lastWakeup + 30_000 > now() || activePushes >= 8) return "throttled";
    route.lastWakeup = now(); activePushes++;
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        options.sendWakeup({ routeId, registration: route.registration, kind }, controller.signal),
        new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error("Push timed out.")); }, 5000); timeout.unref(); }),
      ]);
      return "sent";
    } catch { return "failed"; } finally { clearTimeout(timeout); controller.abort(); activePushes--; }
  }

  app.post("/v1/routes/:routeId/frames", async (request, reply) => {
    const access = owner(request);
    if (typeof access === "number") return reply.code(access).send({ error: "Route unavailable." });
    const input = z.object({ packet: z.unknown().refine(value => value !== undefined), wakeup: z.enum(["attention", "failure"]).optional() }).strict().safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "Invalid frame envelope." });
    if (input.data.wakeup && access.role !== "core") return reply.code(403).send({ error: "Route unavailable." });
    const size = Buffer.byteLength(JSON.stringify(input.data.packet));
    if (size > MAX_FRAME_BYTES) return reply.code(413).send({ error: "Frame is too large." });
    const queue = access.route[access.role === "core" ? "phone" : "core"];
    if (queue.bytes + size > limits.maxQueuedBytes || queuedBytes + size > limits.maxTotalQueuedBytes || queue.packets.length >= 32) return reply.code(429).send({ error: "Delivery queue is full." });
    queue.packets.push(input.data.packet); queue.bytes += size; queuedBytes += size;
    if (queue.pending) queue.pending(take(queue));
    const push = input.data.wakeup ? await wakeup(access.routeId, access.route, input.data.wakeup) : "none";
    return reply.code(202).send({ queued: true, push });
  });
  return app;
}
