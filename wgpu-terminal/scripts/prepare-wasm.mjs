// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { cp, mkdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareFonts } from "./prepare-fonts.mjs";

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
await mkdir(distDir, { recursive: true });
await rm(resolve(distDir, "licenses"), { recursive: true, force: true });
await cp(resolve(repositoryRoot, "zig-out/wgpu-terminal"), distDir, { recursive: true });
await prepareFonts(resolve(distDir, "fonts"));
