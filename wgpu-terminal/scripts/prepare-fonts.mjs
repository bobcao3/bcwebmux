// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Pinned to ryanoasis/nerd-fonts tag v3.5.1 (immutable commit).
const NERD_FONTS_COMMIT = "b894ea7803af6aade63d60a4381e006098ec9c4d";
const BASE_URL = `https://raw.githubusercontent.com/ryanoasis/nerd-fonts/${NERD_FONTS_COMMIT}/patched-fonts/JetBrainsMono/Ligatures`;

const FONT_ASSETS = [
  {
    name: "JetBrainsMonoNerdFontMono-Regular.ttf",
    sha256: "f2a5ea6cfab397445ffab00c0370927b66d61e560a05db5db271b42006381c1a",
  },
  {
    name: "JetBrainsMonoNerdFontMono-Bold.ttf",
    sha256: "bfcf9a917276ffc058867d87cbc8a5b2f1ab0f4b710e9170dc02763ccb80bd4b",
  },
  {
    name: "JetBrainsMonoNerdFontMono-Italic.ttf",
    sha256: "31efd6ead98746f5b0afa1ee6dba60267ad48db36428360bee327bec10621f97",
  },
  {
    name: "JetBrainsMonoNerdFontMono-BoldItalic.ttf",
    sha256: "9dba502e00e35209f6ed2a151c7376c051657b067cdebbc6e52d06cb9002cf31",
  },
  {
    name: "OFL.txt",
    sha256: "30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad",
  },
];

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const defaultFontsDir = resolve(packageRoot, "dist", "fonts");

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function hasMatchingFile(filePath, expectedSha256) {
  try {
    const existing = await readFile(filePath);
    return sha256Hex(existing) === expectedSha256;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function prepareFonts(fontsDir = defaultFontsDir) {
  await mkdir(fontsDir, { recursive: true });
  await Promise.all(
    FONT_ASSETS.map(async ({ name, sha256 }) => {
      const dest = resolve(fontsDir, name);
      if (await hasMatchingFile(dest, sha256)) return;
      const url = `${BASE_URL}/${name}`;
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`GET ${url} failed with HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const actual = sha256Hex(bytes);
      if (actual !== sha256) {
        throw new Error(`SHA-256 mismatch for ${name}: got ${actual}, expected ${sha256}`);
      }
      const tmp = `${dest}.${process.pid}.tmp`;
      try {
        await writeFile(tmp, bytes);
        await rename(tmp, dest);
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    }),
  );
  return fontsDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetDir = process.argv[2] ? resolve(process.argv[2]) : defaultFontsDir;
  await prepareFonts(targetDir);
}
