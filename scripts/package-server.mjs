// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [target, outputDirectory] = process.argv.slice(2);
if (!target || !outputDirectory || !/^[a-zA-Z0-9_-]+$/.test(target)) {
  throw new Error("usage: node scripts/package-server.mjs TARGET OUTPUT_DIRECTORY");
}

const zig = process.env.ZIG || "zig";
const output = resolve(outputDirectory);
const localCache = resolve(process.env.ZIG_LOCAL_CACHE_DIR ?? ".zig-cache");
const name = `bcwebmux-${target}`;
const temporary = await mkdtemp(join(tmpdir(), "bcwebmux-package-"));
const stage = join(temporary, name);

const zigEnvironment = execFileSync(zig, ["env"], { encoding: "utf8" });
function zigPath(field) {
  const match = zigEnvironment.match(new RegExp(`\\.${field} = ("(?:[^"\\\\]|\\\\.)*")`));
  if (!match) throw new Error(`${zig} env did not report ${field}`);
  return JSON.parse(match[1]);
}

async function copy(source, destination) {
  await mkdir(dirname(destination), { recursive: true });
  await cp(source, destination);
}

async function collectLicenses(source, destination) {
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await collectLicenses(from, to);
    } else if (
      entry.isFile() &&
      /^(LICENSE|COPYING|NOTICE|PATENTS|UNLICENSE|OFL)([._-].*)?$/i.test(entry.name)
    ) {
      await copy(from, to);
    }
  }
}

// Parse exact active Go module requirements from server/go.mod so only active
// module licenses are packaged (never stale versions left in GOMODCACHE).
function parseGoModules(goModText) {
  const modules = [];
  let inRequire = false;
  for (const rawLine of goModText.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (line === "require (") {
      inRequire = true;
      continue;
    }
    if (inRequire && line === ")") {
      inRequire = false;
      continue;
    }
    const candidate = inRequire ? line : line.startsWith("require ") ? line.slice(8).trim() : null;
    if (!candidate) continue;
    const [modPath, version] = candidate.split(/\s+/);
    if (modPath && version) modules.push({ modPath, version });
  }
  return modules;
}

function escapeGoModulePath(modPath) {
  return modPath.replace(/[A-Z]/g, (ch) => `!${ch.toLowerCase()}`);
}

try {
  for (const binary of ["bcwebmux-server", "bcwebmux-sessiond", "bcwebmux-worker"]) {
    const source = resolve("zig-out/bin", binary);
    const headers = execFileSync("readelf", ["-l", source], { encoding: "utf8" });
    const dynamic = execFileSync("readelf", ["-d", source], { encoding: "utf8" });
    if (/\bINTERP\b/.test(headers) || /\(NEEDED\)/.test(dynamic)) {
      throw new Error(`${binary} is not fully static`);
    }
    await copy(source, join(stage, binary));
  }

  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    await copy(file, join(stage, file));
  }

  // Copy exact Zig-graph-assembled licenses (deps, fonts, lit-html, provisioned Go).
  const hermeticLicenses = resolve("zig-out/share/licenses");
  const licenseEntries = await readdir(hermeticLicenses);
  if (licenseEntries.length === 0) {
    throw new Error("zig-out/share/licenses is empty; run `zig build licenses` first");
  }
  await cp(hermeticLicenses, join(stage, "licenses"), { recursive: true });

  // Copy only the exact active Go module licenses declared in server/go.mod.
  const goModText = await readFile("server/go.mod", "utf8");
  const goModCache = join(localCache, "go/modules");
  for (const { modPath, version } of parseGoModules(goModText)) {
    const escaped = escapeGoModulePath(modPath);
    const modDir = join(goModCache, `${escaped}@${version}`);
    await collectLicenses(modDir, join(stage, "licenses/go-modules", `${modPath}@${version}`));
  }

  await copy(join(zigPath("lib_dir"), "libc/musl/COPYRIGHT"), join(stage, "licenses/musl.txt"));
  let zigLicenseFound = false;
  for (const source of [
    join(zigPath("lib_dir"), "../LICENSE"),
    "/usr/share/licenses/zig/LICENSE",
  ]) {
    try {
      await copy(source, join(stage, "licenses/Zig.txt"));
      zigLicenseFound = true;
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!zigLicenseFound) throw new Error("The Zig runtime license is missing");

  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  await writeFile(
    join(stage, "BUILD.txt"),
    [
      `Version: ${pkg.version}`,
      `Target: ${target}`,
      `Commit: ${execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()}`,
      `Zig: ${execFileSync(zig, ["version"], { encoding: "utf8" }).trim()}`,
      "Keep bcwebmux-server, bcwebmux-sessiond, and bcwebmux-worker in the same directory.",
      "",
    ].join("\n"),
  );

  await mkdir(output, { recursive: true });
  const archive = `${name}.tar.gz`;
  execFileSync("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-czf",
    join(output, archive),
    "-C",
    temporary,
    name,
  ]);
  const checksum = createHash("sha256")
    .update(await readFile(join(output, archive)))
    .digest("hex");
  await writeFile(join(output, `${archive}.sha256`), `${checksum}  ${archive}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
