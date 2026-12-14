import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url), env = { ...process.env, EXPO_NO_TELEMETRY: "1", EXPO_NO_DOTENV: "1" };
delete env.EXPO_TOKEN;
const cli = require.resolve("expo/bin/cli"), args = process.argv.slice(2);
if (args[0] === "start" && !args.some(arg => ["--tunnel", "--lan", "--localhost"].includes(arg))) args.push("--localhost");
const child = spawn(process.execPath, [cli, ...args], { env, stdio: "inherit" });
child.on("error", () => { console.error("The local Expo command could not start."); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
