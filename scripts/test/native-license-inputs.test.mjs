import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

test("native source notices retain nested Unicode, copyright, and NOTICE texts", async (t) => {
  const { nativeLicenseDocuments } = await import("../../build/scripts/native-licenses.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "native-license-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "src", "unicode"), { recursive: true });
  for (const [name, text] of [["LICENSE-MIT", "Full MIT terms"], ["COPYRIGHT", "Original authors"], ["NOTICE", "Required attribution"], ["src/unicode/LICENSE-UNICODE", "Unicode terms"]]) writeFileSync(path.join(root, name), text);
  const documents = nativeLicenseDocuments(root);
  assert.deepEqual(documents.map((document) => document.name), ["COPYRIGHT", "LICENSE-MIT", "NOTICE", "src/unicode/LICENSE-UNICODE"]);
  assert.equal(documents.find((document) => document.name === "NOTICE").text, "Required attribution");
  symlinkSync(path.join(root, "NOTICE"), path.join(root, "LICENSE-link"));
  assert.throws(() => nativeLicenseDocuments(root), /symlink|regular file/i);
});

test("Cargo notice traversal includes normal and build dependencies and excludes unrelated dev nodes", async () => {
  const { cargoNoticePackages } = await import("../../build/scripts/native-licenses.mjs");
  const packages = ["root", "runtime", "build", "unused"].map((id) => ({ id, name: id, version: "1.0.0", license: "MIT" }));
  const metadata = { packages, resolve: { root: "root", nodes: [
    { id: "root", deps: [{ pkg: "runtime", dep_kinds: [{ kind: null, target: null }] }, { pkg: "build", dep_kinds: [{ kind: "build", target: null }] }, { pkg: "unused", dep_kinds: [{ kind: "dev", target: null }] }] },
    { id: "runtime", deps: [] }, { id: "build", deps: [] }, { id: "unused", deps: [] },
  ] } };
  assert.deepEqual(cargoNoticePackages(metadata).map((pkg) => pkg.name), ["build", "root", "runtime"]);
  metadata.resolve.nodes[1].deps.push({ pkg: "missing", dep_kinds: [{ kind: null, target: null }] });
  assert.throws(() => cargoNoticePackages(metadata), /missing|unresolved/i);
});

test("a missing Cargo license uses only the reviewed text for its exact source commit", async (t) => {
  const { cargoNoticeEntries } = await import("../../build/scripts/native-licenses.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "cargo-license-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["scripts", "source", "core/licenses/native"]) mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, "scripts/license-policy.json"), JSON.stringify({ deny: [], exceptions: [] }));
  const text = "Original upstream license\n", commit = "a".repeat(40);
  writeFileSync(path.join(root, "core/licenses/native/upstream.LICENSE"), text);
  writeFileSync(path.join(root, "source/.cargo_vcs_info.json"), JSON.stringify({ git: { sha1: commit } }));
  const metadata = { packages: [{ id: "root", name: "omitted", version: "1.0.0", license: "MIT", manifest_path: path.join(root, "source/Cargo.toml") }], resolve: { root: "root", nodes: [{ id: "root", deps: [] }] } };
  const overrides = { "omitted@1.0.0": { file: "core/licenses/native/upstream.LICENSE", sha256: createHash("sha256").update(text).digest("hex"), vcsCommit: commit } };
  assert.equal(cargoNoticeEntries({ root, metadata, projectDirectory: path.join(root, "source"), overrides })[0].documents[0].text, text);
  writeFileSync(path.join(root, "source/.cargo_vcs_info.json"), JSON.stringify({ git: { sha1: "b".repeat(40) } }));
  assert.throws(() => cargoNoticeEntries({ root, metadata, projectDirectory: path.join(root, "source"), overrides }), /commit|source/i);
});

test("native source scanning preserves embedded BSD notices and deduplicates identical comments", async (t) => {
  const { nativeCopyrightComments } = await import("../../build/scripts/native-licenses.mjs");
  const root = mkdtempSync(path.join(tmpdir(), "embedded-native-notices-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bsd = "/* Copyright 2025 Upstream\nRedistribution and use in source and binary forms are permitted.\nTHE SOFTWARE IS PROVIDED AS IS.\n*/";
  writeFileSync(path.join(root, "one.c"), bsd + "\nint one(void) { return 1; }\n");
  writeFileSync(path.join(root, "two.h"), bsd + "\nint two(void);\n");
  writeFileSync(path.join(root, "three.cc"), "// Copyright 2024 Other contributor\n// Licensed under the MIT License.\nint three() { return 3; }\n");
  const documents = nativeCopyrightComments(root);
  assert.equal(documents.length, 2);
  assert.ok(documents.some((document) => document.text === bsd));
  assert.ok(documents.some((document) => document.text.includes("Other contributor")));
});

test("the pinned linux-keyutils crate gets both upstream license texts when its archive omits them", async (t) => {
  const { cargoNoticeEntries } = await import("../../build/scripts/native-licenses.mjs");
  const root = path.resolve(import.meta.dirname, "../..");
  const crate = mkdtempSync(path.join(tmpdir(), "linux-keyutils-license-"));
  t.after(() => rmSync(crate, { recursive: true, force: true }));
  writeFileSync(path.join(crate, ".cargo_vcs_info.json"), JSON.stringify({
    git: { sha1: "7b508d396669fd046136e9928283b2eca4bd7bf6" },
  }));
  const metadata = {
    packages: [{
      id: "crate", name: "linux-keyutils", version: "0.2.5", license: "Apache-2.0 OR MIT",
      manifest_path: path.join(crate, "Cargo.toml"),
    }],
    resolve: { root: "crate", nodes: [{ id: "crate", deps: [] }] },
  };
  const [entry] = cargoNoticeEntries({ root, metadata, projectDirectory: root });
  assert.equal(entry.identity, "cargo:linux-keyutils@0.2.5");
  assert.equal(entry.license, "Apache-2.0 OR MIT");
  const license = entry.documents.find(document => document.name === "LICENSE (reviewed upstream)");
  assert.match(license.text, /Apache License\s+Version 2\.0/);
  assert.match(license.text, /Permission is hereby granted, free of charge/);
});
