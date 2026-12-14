// Run by storage.test.ts in several processes at once: contend for a series of exclusive locks at
// the same instants. argv: <dir> <rounds> <periodMs>. Prints "ready", reads the start time (epoch
// ms) from stdin, and at start + r * period asks for the lock <dir>/r<r>/lock. It prints which it
// got as a JSON line, then keeps every lock it got until stdin closes, so a process that's late
// to a round finds that round's lock still held.
import { join } from "node:path";
import { acquireExclusiveLock } from "../../src/index.ts";
const [dir, roundsArg, periodArg] = process.argv.slice(2);
if (!dir || !roundsArg || !periodArg) throw new Error("usage: lock-worker.ts <dir> <rounds> <periodMs>");
const rounds = Number(roundsArg);
const period = Number(periodArg);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const waitUntil = (at: number) => {
  // Sleep most of the way, then spin, so every process asks within a fraction of a millisecond.
  const sleep = at - Date.now() - 2;
  if (sleep > 0) Atomics.wait(sleeper, 0, 0, sleep);
  while (Date.now() < at) {
    // spin
  }
};
let input = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  input += chunk;
  if (started || !input.includes("\n")) return;
  started = true;
  const start = Number(input.split("\n")[0]);
  const held: { readonly release: () => void }[] = [];
  const got: boolean[] = [];
  for (let round = 0; round < rounds; round++) {
    waitUntil(start + round * period);
    const lock = acquireExclusiveLock(join(dir, `r${round}`, "lock"));
    got.push(lock !== undefined);
    if (lock) held.push(lock);
  }
  process.stdout.write(`${JSON.stringify(got)}\n`);
  process.stdin.on("end", () => {
    for (const lock of held) lock.release();
  });
});
process.stdout.write("ready\n");
