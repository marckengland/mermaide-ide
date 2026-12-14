#!/usr/bin/env node
// Archive a built (unsigned) Mermaide and write its SHA-256 (task 1.2). Signing and installers
// come with the release work (task 8.1).
// SPDX-License-Identifier: Apache-2.0
//
// Usage: node build/scripts/package.mjs  →  $MERMAIDE_BUILD_ROOT/dist/mermaide-<platform>-<arch>-<tag>.<zip|tar.gz>
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appRootOf } from "./bundle-core.mjs";
import { electronNoticePath, verifyIdeNotices } from "./ide-notices.mjs";
import { log, readUpstream, run, target, workRoot } from "./lib.mjs";

const { codeOss } = readUpstream();
const { platform, arch } = target();
const source = join(workRoot, `VSCode-${platform}-${arch}`);
if (!existsSync(source)) throw new Error(`Nothing to package: ${source} doesn't exist. Run build.mjs first.`);

// A package must carry current notices for its actual built components and binaries.
const appRoot = appRootOf(source, platform);
verifyIdeNotices({ appRoot, electronLicense: electronNoticePath(appRoot, platform) });

// Refuse a release artifact when the reviewed edit corpus regresses.
run(process.execPath, [fileURLToPath(new URL("../../evals/edit/run.ts", import.meta.url)), "--gate"]);

const dist = join(workRoot, "dist");
mkdirSync(dist, { recursive: true });
const name = `mermaide-${platform}-${arch}-${codeOss.tag}`;
const archive = join(dist, platform === "linux" ? `${name}.tar.gz` : `${name}.zip`);
rmSync(archive, { force: true });

if (platform === "darwin") {
  // ditto keeps the bundle's symlinks, permissions, and extended attributes.
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", join(source, "Mermaide.app"), archive]);
} else if (platform === "linux") {
  run("tar", ["-czf", archive, "-C", workRoot, basename(source)]);
} else {
  // Windows 10+ ships bsdtar, which writes zip archives with -a. Named in full, so Git's GNU tar
  // (which can't write zip) can't shadow it on PATH.
  run(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, "-C", workRoot, basename(source)]);
}

const hash = createHash("sha256");
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const digest = hash.digest("hex");
writeFileSync(`${archive}.sha256`, `${digest}  ${basename(archive)}\n`);
log(`${archive} (sha256 ${digest})`);
