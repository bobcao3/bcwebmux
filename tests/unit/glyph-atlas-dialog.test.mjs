// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function readWeb(relativePath) {
  return await readFile(new URL(`../../web/${relativePath}`, import.meta.url), "utf8");
}

const dialog = await readWeb("GlyphAtlasDialog.js");
assert.match(dialog, /glyph-atlas-layer/);
assert.match(dialog, /readColorAtlas/);
assert.match(dialog, /RGBA overlay/);

const page = await readWeb("index.html");
assert.match(page, /glyph-atlas-layer/);
assert.match(page, /Color overlay/);

console.log("glyph-atlas-dialog: ok");
