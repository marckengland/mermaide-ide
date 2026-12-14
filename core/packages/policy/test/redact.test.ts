// The secret-redaction corpus (R10.5; design: "Security" tests): common credential formats are
// found and replaced with a placeholder that names their kind, and text that only looks random
// (UUIDs, hashes, lockfiles, images, certificates, identifiers) is left alone. The fake secrets
// are generated from a fixed seed so this file holds no literal key a secret scanner would flag.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_ENTROPY_CHECK, Redactor, redactionPlaceholder, shannonEntropy } from "../src/index.ts";
import { createCpuTimer, ratio, threadCpuMs } from "./cpu-timer.ts";

/** mulberry32: a small seeded generator, so the corpus is the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = seeded(0x5ec2e75);
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALNUM = UPPER + LOWER + DIGITS;
const B64 = `${ALNUM}+/`;
const B64URL = `${ALNUM}-_`;
const pick = (alphabet: string, length: number): string => Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
const b64url = (value: string): string => Buffer.from(value).toString("base64url");
const hex = (length: number): string => pick("0123456789abcdef", length);
const uuid = (): string => `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(random() * 4)]}${hex(3)}-${hex(12)}`;

const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey;
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;

/** Each format, the text it sits in, the secret itself, and the kind the placeholder names. */
const SECRETS: readonly { readonly name: string; readonly secret: string; readonly text: (secret: string) => string; readonly kind: string }[] = [
  { name: "AWS access key id", secret: `AKIA${pick("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16)}`, text: (s) => `aws_access_key_id = ${s}`, kind: "aws-access-token" },
  { name: "AWS secret access key", secret: pick(B64, 40), text: (s) => `aws_secret_access_key = ${s}`, kind: "generic-api-key" },
  { name: "AWS secret on its own", secret: pick(B64, 40), text: (s) => `export SECRET ${s}\n`, kind: "high-entropy-string" },
  { name: "GCP API key", secret: `AIza${pick(`${ALNUM}_-`, 35)}`, text: (s) => `const firebase = { apiKey: "${s}" };`, kind: "gcp-api-key" },
  { name: "Azure AD client secret", secret: `${pick(ALNUM, 3)}8Q~${pick(`${ALNUM}_~.-`, 34)}`, text: (s) => `AZURE_CLIENT_SECRET="${s}"`, kind: "azure-ad-client-secret" },
  { name: "Azure storage account key", secret: `${pick(B64, 86)}==`, text: (s) => `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${s};EndpointSuffix=core.windows.net`, kind: "generic-api-key" },
  { name: "GitHub personal access token", secret: `ghp_${pick(ALNUM, 36)}`, text: (s) => `git clone https://${s}@github.com/acme/app.git`, kind: "github-pat" },
  { name: "GitHub fine-grained token", secret: `github_pat_${pick(`${ALNUM}_`, 82)}`, text: (s) => `GH_TOKEN=${s}`, kind: "github-fine-grained-pat" },
  { name: "GitHub OAuth token", secret: `gho_${pick(ALNUM, 36)}`, text: (s) => `{"token": "${s}"}`, kind: "github-oauth" },
  { name: "GitLab personal access token", secret: `glpat-${pick(`${ALNUM}_-`, 20)}`, text: (s) => `PRIVATE-TOKEN: ${s}`, kind: "gitlab-pat" },
  { name: "Slack bot token", secret: `xoxb-${pick(DIGITS, 12)}-${pick(DIGITS, 13)}-${pick(ALNUM, 24)}`, text: (s) => `SLACK_BOT_TOKEN=${s}`, kind: "slack-bot-token" },
  // The rule's match is the whole URL, scheme included.
  { name: "Slack webhook", secret: `https://hooks.slack.com/services/${pick(ALNUM, 9)}/${pick(ALNUM, 11)}/${pick(ALNUM, 24)}`, text: (s) => `curl -X POST ${s} -d '{}'`, kind: "slack-webhook-url" },
  { name: "Stripe secret key", secret: `sk_live_${pick(ALNUM, 32)}`, text: (s) => `Stripe.apiKey = "${s}";`, kind: "stripe-access-token" },
  { name: "Stripe restricted key", secret: `rk_test_${pick(ALNUM, 32)}`, text: (s) => `STRIPE_KEY=${s}`, kind: "stripe-access-token" },
  { name: "OpenAI project key", secret: `sk-proj-${pick(B64URL, 74)}T3BlbkFJ${pick(B64URL, 74)}`, text: (s) => `OPENAI_API_KEY=${s}`, kind: "openai-api-key" },
  { name: "Anthropic API key", secret: `sk-ant-api03-${pick(B64URL, 93)}AA`, text: (s) => `client = Anthropic(api_key="${s}")`, kind: "anthropic-api-key" },
  { name: "npm token", secret: `npm_${pick(`${LOWER}${DIGITS}`, 36)}`, text: (s) => `//registry.npmjs.org/:_authToken=${s}`, kind: "npm-access-token" },
  {
    name: "JWT",
    secret: `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify({ sub: "1234567890", name: "Sample User", iat: 1_700_000_000 }))}.${pick(B64URL, 43)}`,
    text: (s) => `Authorization: Bearer ${s}`,
    kind: "jwt",
  },
  { name: "RSA private key (PKCS#8)", secret: rsa.export({ type: "pkcs8", format: "pem" }).toString().trim(), text: (s) => `key.pem:\n${s}\n`, kind: "private-key" },
  { name: "RSA private key (PKCS#1)", secret: rsa.export({ type: "pkcs1", format: "pem" }).toString().trim(), text: (s) => `${s}\n`, kind: "private-key" },
  { name: "EC private key", secret: ec.export({ type: "sec1", format: "pem" }).toString().trim(), text: (s) => `${s}\n`, kind: "private-key" },
  { name: "password in a URL", secret: pick(ALNUM, 24), text: (s) => `DATABASE_PASSWORD=${s}`, kind: "generic-api-key" },
  { name: "generic high-entropy token", secret: pick(B64URL, 48), text: (s) => `session: ${s}`, kind: "high-entropy-string" },
];

const redactor = new Redactor();

describe("secret formats", () => {
  for (const sample of SECRETS) {
    it(`redacts a ${sample.name}`, () => {
      const text = sample.text(sample.secret);
      const result = redactor.redact(text);
      expect(result.text).not.toContain(sample.secret);
      expect(result.findings.map((finding) => finding.kind)).toContain(sample.kind);
      expect(result.text).toContain(redactionPlaceholder(sample.kind));
      // The rest of the text survives, so the model still knows what was there.
      expect(result.text).toBe(text.replace(sample.secret, redactionPlaceholder(sample.kind)));
    });
  }

  it("redacts every secret in one output, keeping the text between them", () => {
    const text = SECRETS.map((sample, index) => `line ${index}: ${sample.text(sample.secret)}`).join("\n");
    const result = redactor.redact(text);
    for (const sample of SECRETS) expect(result.text, sample.name).not.toContain(sample.secret);
    for (let index = 0; index < SECRETS.length; index++) expect(result.text).toContain(`line ${index}: `);
  });
});

describe("placeholders", () => {
  it("say what kind of secret was removed and nothing of its value", () => {
    const secret = `ghp_${pick(ALNUM, 36)}`;
    const result = redactor.redact(`token ${secret}`);
    expect(result.text).toBe("token [redacted:github-pat]");
    // No prefix, suffix, length, or hash of the value is left.
    for (let size = 4; size <= secret.length; size++) expect(result.text).not.toContain(secret.slice(-size));
  });

  it("are stable: the same text redacts the same way every time, and redacting again changes nothing", () => {
    const text = SECRETS.map((sample) => sample.text(sample.secret)).join("\n");
    const once = new Redactor().redact(text).text;
    expect(new Redactor().redact(text).text).toBe(once);
    expect(redactor.redact(text).text).toBe(once);
    expect(redactor.redact(once)).toEqual({ text: once, findings: [] });
  });
});

describe("text that isn't a secret", () => {
  const clean = (text: string) => expect(redactor.detect(text), text.slice(0, 200)).toEqual([]);

  it("leaves UUIDs, commit ids, and hex digests alone", () => {
    clean(Array.from({ length: 200 }, uuid).join("\n"));
    clean(Array.from({ length: 200 }, () => `commit ${hex(40)}\nsha256:${hex(64)}  file.tar.gz`).join("\n"));
  });

  it("leaves lockfiles alone: the repository's package-lock.json, yarn.lock, and go.sum lines", () => {
    clean(readFileSync(new URL("../../../../package-lock.json", import.meta.url), "utf8"));
    clean(Array.from({ length: 100 }, () => `  resolved "https://registry.yarnpkg.com/pkg/-/pkg-1.0.0.tgz#${hex(40)}"\n  integrity sha512-${pick(B64, 86)}==`).join("\n"));
    clean(Array.from({ length: 100 }, () => `github.com/acme/mod v1.2.3 h1:${pick(B64, 43)}=\ngithub.com/acme/mod v1.2.3/go.mod h1:${pick(B64, 43)}=`).join("\n"));
  });

  it("leaves base64 images, wrapped blobs, and certificates alone", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(pick(ALNUM, 3000))]).toString("base64");
    clean(`<img src="data:image/png;base64,${png}">`);
    clean(`background: url(data:image/png;base64,${pick(B64, 120)}=);`);
    const body = Buffer.from(pick(ALNUM, 900)).toString("base64").replace(/(.{64})/g, "$1\n");
    clean(`-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`);
    clean(Buffer.from(pick(ALNUM, 900)).toString("base64").replace(/(.{76})/g, "$1\n"));
  });

  it("leaves code, paths, identifiers, and alphabets alone", () => {
    clean(readFileSync(new URL("../src/policy.ts", import.meta.url), "utf8"));
    clean("See https://github.com/jestjs/jest/blob/25a8785584c9d54a05887001ee7f498d489a5441/packages/jest-worker/src/workers/ChildProcessWorker.ts#L463");
    clean('diag(1295, "ECMAScript_imports_and_exports_cannot_be_written_in_a_CommonJS_file_under_verbatimModuleSyntax_1295")');
    clean('const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";');
    clean("/Users/someone/projects/app/node_modules/@scope/Package2Name/dist/index.js");
    clean("aws_access_key_id = AKIAIOSFODNN7EXAMPLE");
  });

  it("keeps the entropy check's bounds", () => {
    expect(DEFAULT_ENTROPY_CHECK).toEqual({ minLength: 32, maxLength: 256, threshold: 4.5 });
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("ab")).toBe(1);
    // Hex can't reach the threshold, however random.
    expect(shannonEntropy("0123456789abcdef".repeat(4))).toBe(4);
    const short = pick(B64, 31);
    expect(redactor.detect(`value ${short}`)).toEqual([]);
  });
});

describe("values the Core substituted", () => {
  it("are redacted wherever they appear, named by their reference, before any rule", () => {
    const known = new Redactor();
    const value = `sk_live_${pick(ALNUM, 32)}`;
    known.remember("STRIPE_KEY", value);
    known.remember("SHORT", "abc");
    const result = known.redact(`first ${value}, again ${value}; abc stays`);
    expect(result.text).toBe("first [redacted:$env:STRIPE_KEY], again [redacted:$env:STRIPE_KEY]; abc stays");
    expect(result.findings.map((finding) => finding.source)).toEqual(["reference", "reference"]);
  });

  it("are caught even when they look like nothing", () => {
    const known = new Redactor();
    known.remember("PIN_CODE", "correct horse battery");
    expect(known.redact("the pin is correct horse battery.").text).toBe("the pin is [redacted:$env:PIN_CODE].");
  });
});

describe("paths", () => {
  it("apply a rule's file scope only when the file is known", () => {
    const text = `<add key="ClearTextPassword" value="${pick(ALNUM, 16)}" />`;
    expect(redactor.detect(text, { path: "NuGet.config" }).map((finding) => finding.kind)).toContain("nuget-config-password");
    expect(redactor.detect(text, { path: "src/app.ts" }).map((finding) => finding.kind)).not.toContain("nuget-config-password");
    expect(redactor.detect(text).map((finding) => finding.kind)).toContain("nuget-config-password");
  });
});

describe("performance", () => {
  // Budgets are for the reference machine (an Apple M5 Pro on Node 24, where the reference
  // workload below takes REFERENCE_MS). Elsewhere they scale with how long that workload takes in
  // this process, measured alongside each case, so a slower machine gets a proportionally larger
  // budget, up to a fixed ceiling. Each case must also scale linearly: the same input eight times
  // as long may take at most LINEAR_LIMIT times as long (linear is 8×, quadratic 64×). Times are
  // this thread's CPU time, so other processes competing for the CPU (a parallel test run, a busy
  // CI host) barely move them, where wall-clock time can jump tenfold. Each test annotates what
  // it measured, for the JSON reporter.

  // Every measurement, the reference workload's included, repeats its call until the clock has
  // moved by at least 20 ms and 50 of its steps (cpu-timer.ts), so a coarse CPU clock can't
  // measure a short call as 0 ms.
  const timer = createCpuTimer({ clock: threadCpuMs });
  const clockNote = `clock step ${timer.resolutionMs.toFixed(3)} ms, rounds of ${timer.roundMs.toFixed(0)} ms`;

  /** 256 KiB of words, assignments, and base64 runs, from its own seed so it's the same whatever ran before. */
  const referenceText = (() => {
    const next = seeded(0x7e1f);
    const from = (alphabet: string, length: number): string => Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
    const words = ["const", "token", "value", "request", "user", "path", "error", "config", "secret_name", "api.version"];
    const parts: string[] = [];
    for (let size = 0; size < 256 * 1024; ) {
      const roll = next();
      const part = roll < 0.6 ? (words[Math.floor(next() * words.length)] ?? "") : roll < 0.85 ? `${from("abcdefghij_", 6)} = "${from("0123456789abcdef", 12)}"` : from(B64, 40);
      parts.push(part);
      size += part.length + 1;
    }
    return parts.join(" ");
  })();
  const REFERENCE_PATTERNS = [/[\w.-]{0,20}?(?:token|secret|key)[\w.-]*\s*[:=]\s*["']?([\w+/=-]{8,})/g, /[A-Za-z0-9+/]{32,}={0,2}/g, /\b[a-z_]+\b/gi];
  /** The same kinds of work as the redactor (backtracking regex scans, lowercasing, splitting, counting), none of its code. */
  const referenceWorkload = (): number => {
    let count = 0;
    for (const pattern of REFERENCE_PATTERNS) for (const _ of referenceText.matchAll(pattern)) count++;
    const seen = new Map<string, number>();
    for (const word of referenceText.toLowerCase().split(/\s+/)) seen.set(word, (seen.get(word) ?? 0) + 1);
    return count + seen.size;
  };
  /** The reference workload's CPU time on the reference machine (the fastest of repeated runs there). */
  const REFERENCE_MS = 8;
  /** Budgets never scale past this multiple: the backstop against a machine so slow it hides a regression. */
  const CEILING = 5;
  /** How many times longer the large input of a linearity check is than the small one. */
  const LINEAR_FACTOR = 8;
  /**
   * How much longer the large input may take: linear is 8× (less where fixed costs weigh on the
   * small one), quadratic 64×. Halfway between the two on a log scale would be 22.6×; 16× leaves
   * linear twice its ratio and catches a quadratic part that takes a fifth of the small input's time.
   */
  const LINEAR_LIMIT = 16;
  /** Rounds per linearity check: the check takes the fastest of each. */
  const LINEAR_ROUNDS = 7;

  type Annotate = (message: string) => Promise<unknown>;

  /** Redaction time against its budget, with the numbers in the failure message and an annotation. */
  const expectWithinBudget = async (annotate: Annotate, text: string, nominalMs: number): Promise<void> => {
    const { first: reference, second: ms } = timer.msPerCall(referenceWorkload, () => redactor.redact(text), 3);
    const budget = nominalMs * Math.min(CEILING, Math.max(1, ratio(reference, REFERENCE_MS, "reference workload against the reference machine")));
    const margin = ratio(budget, ms, "budget against the redaction time");
    const report = `${ms.toFixed(1)} ms, budget ${budget.toFixed(0)} ms (${nominalMs} ms nominal; reference workload ${reference.toFixed(1)} ms here, ${REFERENCE_MS} ms on the reference machine): margin ${margin.toFixed(1)}× (${clockNote})`;
    await annotate(`budget: ${report}`);
    expect(ms, report).toBeLessThan(budget);
  };
  /** An input LINEAR_FACTOR times as long (from the same generator) takes at most LINEAR_LIMIT times as long. */
  const expectLinear = async (annotate: Annotate, make: (size: number) => string, size: number): Promise<void> => {
    const small = make(size);
    const large = make(size * LINEAR_FACTOR);
    const { first: one, second: many } = timer.msPerCall(() => redactor.redact(small), () => redactor.redact(large), LINEAR_ROUNDS);
    const times = ratio(many, one, `${large.length} characters against ${small.length}`);
    const report = `${large.length} characters ${many.toFixed(2)} ms, ${small.length} characters ${one.toFixed(2)} ms: ${times.toFixed(2)}× (limit ${LINEAR_LIMIT}×; ${clockNote})`;
    await annotate(`linear: ${report}`);
    expect(times, report).toBeLessThan(LINEAR_LIMIT);
  };

  const MIB = 1024 * 1024;
  /** Lines from `line` up to `size` characters. */
  const lines = (size: number, line: (index: number) => string): string => {
    const out: string[] = [];
    for (let index = 0, length = 0; length < size; index++) {
      const next = line(index);
      out.push(next);
      length += next.length + 1;
    }
    return out.join("\n").slice(0, size);
  };
  /** `unit` repeated to `size` characters. */
  const repeated = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  /** Words from `word` joined by `separator`, up to `size` characters. */
  const words = (size: number, separator: string, word: () => string): string => {
    const out: string[] = [];
    for (let length = 0; length < size; ) {
      const next = word();
      out.push(next);
      length += next.length + separator.length;
    }
    return out.join(separator).slice(0, size);
  };
  const source = readFileSync(new URL("../src/policy.ts", import.meta.url), "utf8");
  const cases: Record<string, (size: number) => string> = {
    "log output with keywords on every line": (size) => lines(size, (i) => `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z INFO auth token refreshed for api key id=${hex(12)} user=${uuid()}`),
    "a base64 blob": (size) => Buffer.from(pick(ALNUM, (size * 3) / 4)).toString("base64"),
    "a wrapped base64 file": (size) => Buffer.from(pick(ALNUM, (size * 3) / 4)).toString("base64").replace(/(.{76})/g, "$1\n"),
    "repeated assignments": (size) => "key=".repeat(size / 4),
    "long curl lines": (size) => `curl ${"-H x ".repeat(size / 5)}`,
    // The curl and NuGet rules run from each anchor to the end of its line (rule-search.ts).
    "many curls on one line": (size) => repeated("curl -H x ", size),
    "many curl -u on one line": (size) => repeated("curl -u x ", size),
    "curl on every line, with CRLF": (size) => lines(size, (i) => `curl -H x -u y ${i}\r`),
    "many NuGet entries on one line": (size) => repeated('<add key="Password" value="xxxxxxxx" ', size),
    // Many findings: each one's line, and whether it overlaps another, took a pass over the line or the findings (redact.ts).
    "many GitHub tokens on one line": (size) => words(size, " ", () => `ghp_${pick(ALNUM, 36)}`),
    "a minified JSON of credentials": (size) => `{${words(size - 2, ",", () => `"svc_${hex(4)}":{"api_key":"${pick(B64, 40)}","token":"ghp_${pick(ALNUM, 36)}"}`)}}`,
    "an env file of tokens": (size) => lines(size, (i) => `SERVICE_${i}_TOKEN=ghp_${pick(ALNUM, 36)}`),
    "random tokens on one line": (size) => words(size, " ", () => pick(ALNUM, 40)),
    "source code": (size) => source.repeat(Math.ceil(size / source.length)).slice(0, size),
  };
  for (const [name, make] of Object.entries(cases)) {
    it(`redacts ${name} (1 MiB) in under a second on the reference machine`, async ({ annotate }) => {
      const text = make(MIB);
      expect(text.length).toBeGreaterThan(MIB * 0.9);
      await expectWithinBudget(annotate, text, 1000);
    }, 60_000);

    it(`redacts ${name} in linear time (1 MiB against 128 KiB)`, async ({ annotate }) => {
      await expectLinear(annotate, make, MIB / LINEAR_FACTOR);
    }, 60_000);
  }

  const toolOutput = (size: number): string => lines(size, (i) => `src/file${i}.ts:${i}: const token = process.env.API_TOKEN ?? "${hex(8)}";`);
  it("redacts a typical 64 KiB tool output in under 50 ms on the reference machine", async ({ annotate }) => {
    await expectWithinBudget(annotate, toolOutput(64 * 1024), 50);
  }, 60_000);

  it("redacts tool output in linear time (64 KiB against 8 KiB)", async ({ annotate }) => {
    await expectLinear(annotate, toolOutput, (64 * 1024) / LINEAR_FACTOR);
  }, 60_000);
});
