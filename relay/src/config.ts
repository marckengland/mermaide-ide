import { createPrivateKey } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { createPushSender, type PushConfig } from "./push.ts";

function privateFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65_536) throw new Error();
    const bytes = Buffer.alloc(65_537), length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length > 65_536) throw new Error();
    return bytes.subarray(0, length).toString("utf8");
  } finally { closeSync(fd); }
}

export function loadPushConfig(env: NodeJS.ProcessEnv): PushConfig {
  try {
    const config: PushConfig = {};
    if (Object.entries(env).some(([key, value]) => key.startsWith("MERMAIDE_RELAY_APNS_") && value)) {
      const raw = z.object({ teamId: z.string(), keyId: z.string(), topic: z.string(), keyFile: z.string().min(1), sandbox: z.enum(["0", "1"]).default("0") }).parse({
        teamId: env.MERMAIDE_RELAY_APNS_TEAM_ID, keyId: env.MERMAIDE_RELAY_APNS_KEY_ID, topic: env.MERMAIDE_RELAY_APNS_TOPIC,
        keyFile: env.MERMAIDE_RELAY_APNS_KEY_FILE, sandbox: env.MERMAIDE_RELAY_APNS_SANDBOX,
      });
      config.apns = { teamId: raw.teamId, keyId: raw.keyId, topic: raw.topic, sandbox: raw.sandbox === "1", privateKey: createPrivateKey(privateFile(raw.keyFile)) };
    }
    if (env.GOOGLE_APPLICATION_CREDENTIALS) {
      const account = z.object({ type: z.literal("service_account"), project_id: z.string(), client_email: z.string(), private_key: z.string() }).parse(JSON.parse(privateFile(env.GOOGLE_APPLICATION_CREDENTIALS)));
      config.fcm = { projectId: account.project_id, clientEmail: account.client_email, privateKey: createPrivateKey(account.private_key) };
    }
    createPushSender(config);
    return config;
  } catch { throw new Error("Invalid push delivery configuration."); }
}
