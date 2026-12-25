// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tier = process.argv[2];

async function listMatches(relativeDir, predicate) {
  const dir = path.join(repoRoot, relativeDir);
  const entries = (await readdir(dir)).filter(predicate).sort();
  return entries.map((name) => path.join(dir, name));
}

async function resolveFiles(name) {
  switch (name) {
    case "unit":
      return [
        ...(await listMatches(
          "wgpu-terminal/test",
          (f) => f.endsWith(".test.mjs") && !f.endsWith(".wasm.test.mjs"),
        )),
        ...(await listMatches(
          "tests/unit",
          (f) => f.endsWith(".test.mjs") && !f.endsWith(".wasm.test.mjs"),
        )),
      ];
    case "wasm":
      return [
        ...(await listMatches("wgpu-terminal/test", (f) => f.endsWith(".wasm.test.mjs"))),
        ...(await listMatches("tests/unit", (f) => f.endsWith(".wasm.test.mjs"))),
      ];
    case "integration":
      return await listMatches("tests/integration", (f) => f.endsWith(".mjs"));
    case "e2e":
      return await listMatches("tests/e2e", (f) => f.endsWith(".mjs"));
    default:
      console.error("usage: node scripts/run-tests.mjs <unit|wasm|integration|e2e>");
      process.exit(2);
  }
}

const files = await resolveFiles(tier);
const extraArgs = process.argv.slice(3);
const failures = [];

for (const file of files) {
  const label = path.relative(repoRoot, file);
  const start = performance.now();
  process.stdout.write(`RUN  ${label}\n`);
  const result = spawnSync(process.execPath, [file, ...extraArgs], {
    cwd: repoRoot,
    stdio: "inherit",
    env: process.env,
  });
  const elapsedMs = Math.round(performance.now() - start);
  if (result.status !== 0) {
    failures.push(label);
    process.stdout.write(`FAIL ${label} (${elapsedMs}ms)\n`);
  } else {
    process.stdout.write(`PASS ${label} (${elapsedMs}ms)\n`);
  }
}

if (failures.length > 0) {
  console.error(
    `\n${tier}: ${failures.length}/${files.length} failed:\n  ${failures.join("\n  ")}`,
  );
  process.exit(1);
}
console.log(`\n${tier}: ${files.length}/${files.length} passed`);
