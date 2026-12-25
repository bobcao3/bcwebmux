// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { cp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(packageRoot, "..");
const zig = process.env.ZIG || "zig";
const result = spawnSync(zig, ["build", "wasm", "--release=small"], {
  cwd: repositoryRoot,
  stdio: "inherit",
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const distDir = resolve(packageRoot, "dist");
await rm(distDir, { recursive: true, force: true });
await cp(resolve(repositoryRoot, "zig-out/wgpu-terminal"), distDir, { recursive: true });
