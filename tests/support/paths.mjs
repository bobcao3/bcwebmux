// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import path from "node:path";
import { fileURLToPath } from "node:url";

const supportDir = path.dirname(fileURLToPath(import.meta.url));
export const testsDir = path.resolve(supportDir, "..");
export const repoRoot = path.resolve(testsDir, "..");
export const webSourceDir = path.join(repoRoot, "web");
export const fixturesDir = path.join(testsDir, "fixtures");
export const goldenDir = path.join(testsDir, "golden");
export const screenshotsDir =
  process.env.BCWEBMUX_SCREENSHOT_DIR || path.join(repoRoot, "zig-out", "screenshots");

export const defaultServerPath = path.join(repoRoot, "zig-out", "bin", "bcwebmux-server");
export const defaultSessiondPath = path.join(repoRoot, "zig-out", "bin", "bcwebmux-sessiond");
export const defaultWebRoot = path.join(repoRoot, "zig-out", "web");
export const defaultWasmPath = path.join(repoRoot, "zig-out", "wgpu-terminal", "terminal.wasm");

export function resolveServerPath(arg) {
  return path.resolve(arg || process.env.BCWEBMUX_SERVER || defaultServerPath);
}

export function resolveSessiondPath(arg) {
  return path.resolve(arg || process.env.BCWEBMUX_SESSIOND || defaultSessiondPath);
}

export function resolveWebRoot(arg) {
  return path.resolve(
    arg || process.env.BCWEBMUX_WEB_ROOT || process.env.BCWEBMUX_TEST_WEB_ROOT || defaultWebRoot,
  );
}

export function resolveWasmPath(arg) {
  return path.resolve(arg || process.env.BCWEBMUX_WASM || defaultWasmPath);
}
