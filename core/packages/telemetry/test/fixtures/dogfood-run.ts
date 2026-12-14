// A Core-like process for the dogfood crash tests: it starts a recorder in the given data dir,
// prints its run id, and then ends the way the test asks, without a clean shutdown.
//   node dogfood-run.ts <dataDir> <session> <kill|throw|clean>
import { DogfoodRecorder } from "../../src/index.ts";

const [dataDir = "", session = "", how = "kill"] = process.argv.slice(2);
const { recorder } = DogfoodRecorder.start({ dataDir, sessionId: session, pid: process.pid, version: "test", workspaceHash: "ws" });
recorder.recordStartup(123);
process.on("uncaughtException", (error) => {
  recorder.recordCrash(error);
  process.exit(1);
});
process.stdout.write(`${recorder.runId}\n`);
if (how === "kill") process.kill(process.pid, "SIGKILL");
else if (how === "throw") setTimeout(() => { throw new Error("boom in the Core"); }, 0);
else recorder.close();
