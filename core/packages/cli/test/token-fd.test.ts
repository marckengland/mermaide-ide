import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/token.ts", import.meta.url))).href;
async function childToken(value: string, extraEnv: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const source = `import {readCoreToken}from${JSON.stringify(moduleUrl)};try{const token=await readCoreToken({fd:3,env:process.env,timeoutMs:1000});console.log(JSON.stringify({length:token.length,envRemoved:process.env.MERMAIDE_CORE_TOKEN===undefined}));}catch(error){console.error(error.message);process.exitCode=2;}`;
  const env = { ...process.env, ...extraEnv }; if (!("MERMAIDE_CORE_TOKEN" in extraEnv)) delete env.MERMAIDE_CORE_TOKEN;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout?.on("data", (chunk) => stdout += chunk); child.stderr?.on("data", (chunk) => stderr += chunk);
  const pipe = child.stdio[3] as import("node:stream").Writable; pipe.on("error", () => undefined); pipe.end(value);
  return new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve({ stdout, stderr, code })); });
}
it("reads a token from an anonymous inherited descriptor without printing it", async () => {
  const token = randomBytes(32).toString("base64url"), result = await childToken(token + "\n");
  expect(result.code).toBe(0); expect(JSON.parse(result.stdout)).toEqual({ length: 43, envRemoved: true }); expect(result.stdout + result.stderr).not.toContain(token);
});
it("refuses oversized, malformed, or ambiguous credential inputs without echoing them", async () => {
  for (const value of ["x".repeat(600), "short", "x".repeat(43) + "\nextra"]) { const result = await childToken(value); expect(result.code).toBe(2); expect(result.stdout + result.stderr).not.toContain(value); }
  const token = randomBytes(32).toString("base64url"), result = await childToken(token, { MERMAIDE_CORE_TOKEN: token }); expect(result.code).toBe(2); expect(result.stderr).not.toContain(token);
});
