// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { resolveWasmPath } from "./support.mjs";
import { TerminalCore } from "../src/TerminalCore.js";
import { parseFramePacket } from "../src/FramePacket.js";
import { generateGrain } from "../src/browser/render/Grain.js";
import {
  FRAME_ABI,
  CELL_SIZE,
  STYLE_SIZE,
  FRAME_SIZE,
  SUBMISSION_SIZE,
  MAX_RUN_TEXT_BYTES,
} from "../src/browser/render/FrameSchema.js";

const grain = generateGrain();
// Golden from the previous Zig xorshift32 generator: preserve signed bytes and shuffle.
assert.equal(
  createHash("sha256").update(grain).digest("hex"),
  "e42c5d8c94feb4091aa375e532590ad4975b2e93d30162d3c56cb9f4418e0dc4",
);
assert.deepEqual(generateGrain(), grain);

const wasmPath = resolveWasmPath();
const wasmUrl = wasmPath instanceof URL ? wasmPath : pathToFileURL(resolve(wasmPath));
const module = await WebAssembly.compile(await readFile(wasmPath));
const names = WebAssembly.Module.imports(module).map((entry) => entry.name);
assert.ok(!names.includes("gpu_submit"));
assert.ok(!names.includes("gpu_init"));
assert.ok(!names.includes("gpu_text_backend"));
const expectations = {
  cellSize: CELL_SIZE,
  styleSize: STYLE_SIZE,
  frameSize: FRAME_SIZE,
  packetSize: SUBMISSION_SIZE,
  maxCells: 256,
  maxStyles: 257,
  atlas: { columns: 16, tileWidth: 8, tileHeight: 16 },
};
const fontFaces = await Promise.all(
  [
    "JetBrainsMonoNerdFontMono-Regular.ttf",
    "JetBrainsMonoNerdFontMono-Bold.ttf",
    "JetBrainsMonoNerdFontMono-Italic.ttf",
    "JetBrainsMonoNerdFontMono-BoldItalic.ttf",
  ].map(async (name) => {
    try {
      return await readFile(new URL(`fonts/${name}`, wasmUrl));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return await readFile(new URL(`../dist/fonts/${name}`, import.meta.url));
    }
  }),
);

// Restores must resize renderer admission before any active or inactive core
// can be rendered; ATTACH_BEGIN's current geometry need not match the snapshot.
for (const hosted of [false, true]) {
  const core = new TerminalCore({ renderer: "canvas" });
  Object.assign(core._state, { cols: 8, rows: 3 });
  const calls = [];
  let accepted = false;
  core._wasm = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    term_snapshot_reserve: () => 16,
    term_snapshot_restore: () => Number(accepted),
    term_cols: () => 113,
    term_rows: () => 44,
    term_invalidate_frame_cache: () => calls.push("invalidate"),
  };
  const checkGeometry = () => assert.deepEqual([core.cols, core.rows], [113, 44]);
  core._schedule = () => {
    checkGeometry();
    calls.push("schedule");
  };
  if (hosted) {
    core._host = {
      _prepareTerminalFrame(restored, cells) {
        assert.equal(restored, core);
        checkGeometry();
        assert.equal(cells, 4972);
        calls.push("capacity");
      },
      _coreRestored(restored) {
        assert.equal(restored, core);
        checkGeometry();
        assert.deepEqual(calls, ["capacity", "invalidate"]);
        calls.push("restored");
      },
    };
  }
  assert.throws(() => core.restoreSnapshot(new Uint8Array([1])), /snapshot restore failed/);
  assert.deepEqual([core.cols, core.rows], [8, 3]);
  assert.deepEqual(calls, []);
  accepted = true;
  core.restoreSnapshot(new Uint8Array([1]));
  checkGeometry();
  assert.deepEqual(
    calls,
    hosted ? ["capacity", "invalidate", "restored"] : ["invalidate", "schedule"],
  );
}

// Canvas opens and renders with unreachable WASM font URLs. Only a switch to STB loads them.
{
  const previousFetch = globalThis.fetch;
  const requests = [];
  let fontFailure = true;
  let releaseFonts;
  let fontGate = Promise.resolve();
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).endsWith(".wasm"))
      return new Response(await readFile(wasmPath), {
        headers: { "Content-Type": "application/wasm" },
      });
    await fontGate;
    if (fontFailure) return new Response(null, { status: 404 });
    return new Response(fontFaces[Number(new URL(url).pathname.slice(1, 2))]);
  };
  const core = new TerminalCore({
    renderer: "canvas",
    wasmUrl: "https://canvas-font-test.test/terminal.wasm",
    wasmFontUrls: [0, 1, 2, 3].map((i) => `${i}.ttf`),
  });
  try {
    await core.open({ cols: 8, rows: 3 });
    assert.equal(requests.length, 1);
    assert.equal(core._fontFaces, null);
    core.setGlyphPartition({ baseSlot: 0, slotCapacity: 256, generation: 1 }, 16);
    core.setRenderMetrics({ cellWidth: 8, cellHeight: 16, fontSize: 15 });
    core.write("中😀e\u0301👩🏽‍💻🇯🇵❤️");
    core.consumeFrame((packet) => {
      assert.equal(packet.bitmapUploadsCount, 0);
      const texts = [];
      for (let i = 0; i < packet.canvasRequestsCount; ++i) {
        const offset = packet.canvasRequests.getUint32(i * 24 + 12, true);
        const length = packet.canvasRequests.getUint32(i * 24 + 16, true);
        texts.push(new TextDecoder().decode(packet.canvasText.subarray(offset, offset + length)));
      }
      for (const text of ["中", "😀", "e\u0301", "👩🏽‍💻", "🇯🇵", "❤️"])
        assert.ok(texts.includes(text), text);
    }, expectations);
    core.setRenderMetrics({ cellWidth: 65535, cellHeight: 65535, fontSize: 15 });
    assert.throws(() => core.consumeFrame(() => {}, expectations), /frame preparation failed/);
    assert.equal(
      core._wasm.term_frame_token(),
      0,
      "oversized Canvas runs fail without trapping or borrowing",
    );
    core.setRenderMetrics({ cellWidth: 8, cellHeight: 16, fontSize: 15 });
    await assert.rejects(core.setRenderer("kb-stb"), /font request failed/);
    assert.equal(core.options.renderer, "canvas");
    fontFailure = false;
    fontGate = new Promise((resolve) => {
      releaseFonts = resolve;
    });
    const staleSwitch = core.setRenderer("kb-stb");
    await core.setRenderer("canvas");
    releaseFonts();
    await staleSwitch;
    assert.equal(
      core.options.renderer,
      "canvas",
      "late font load cannot commit a superseded switch",
    );
    await core.setRenderer("kb-stb");
    assert.equal(core.options.renderer, "kb-stb");
    core.write("\x1b[2J\x1b[HASCII");
    core.consumeFrame((packet) => assert.ok(packet.bitmapUploadsCount > 0), expectations);
  } finally {
    core.dispose();
    globalThis.fetch = previousFetch;
  }
}
for (const renderer of ["kb-stb", "canvas"]) {
  const core = new TerminalCore({ renderer });
  core._fontFaces = renderer === "kb-stb" ? fontFaces : null;
  const imports = core._createWasmImports();
  assert.ok(!("gpu_init" in imports.host));
  assert.ok(!("gpu_text_backend" in imports.host));
  core._wasm = (await WebAssembly.instantiate(module, imports)).exports;
  const e = core._wasm;
  e.term_bootstrap();
  assert.deepEqual([e.term_cols(), e.term_rows()], [0, 0]);
  assert.equal(e.term_init(8, 3), 1);
  assert.deepEqual([e.term_cols(), e.term_rows()], [8, 3]);
  Object.assign(core._state, { cols: 8, rows: 3 });
  assert.equal(
    e.term_frame_prepare(),
    -1,
    "missing metrics preparation fails without leaving a borrow",
  );
  assert.equal(e.term_frame_token(), 0);
  assert.equal(await core.setRenderer(renderer), renderer);
  core.setGlyphPartition({ baseSlot: 0, slotCapacity: 256, generation: 1 }, 16);
  core.setRenderMetrics({ cellWidth: 8, cellHeight: 16, fontSize: 15 });
  core.setTextViewEnabled(true);
  core.write("ABC");
  let frame;
  core.consumeFrame((value) => {
    frame = value;
  }, expectations);
  assert.equal(frame.fullFrame, true);
  assert.equal(frame.textChanged, true);
  assert.equal(frame.graphicsRevision, 0);
  assert.ok(!("memory" in frame));
  assert.ok(!("cellsPtr" in frame));
  assert.ok(renderer === "kb-stb" ? frame.bitmapUploadsCount > 0 : frame.canvasRequestsCount > 0);
  assert.equal(
    core.consumeFrame(() => {
      throw new Error("unexpected consumer");
    }, expectations),
    0,
  );

  const failures = [
    () => {
      throw new Error("consumer failure");
    },
    () => false,
    () => Promise.resolve(),
    () => Promise.reject(new Error("async consumer rejected")),
    () => ({
      get then() {
        throw new Error("then getter failed");
      },
    }),
    () => core.write("nested"),
    () => core.reset(),
    () => core.dispose(),
    () => core.consumeFrame(() => {}, expectations),
    () => core.setTheme(core.options.theme),
  ];
  for (const failure of failures) {
    core.write("x");
    assert.throws(() => core.consumeFrame(failure, expectations));
    assert.equal(core.ready, true);
    frame = undefined;
    core.consumeFrame((value) => {
      frame = value;
    }, expectations);
    assert.equal(frame.fullFrame, true);
    assert.equal(frame.textChanged, true);
    assert.equal(frame.stylesFirst, 0);
    assert.ok(renderer === "kb-stb" ? frame.bitmapUploadsCount > 0 : frame.canvasRequestsCount > 0);
    assert.equal(
      core.consumeFrame(() => {
        throw new Error("unexpected consumer");
      }, expectations),
      0,
    );
  }
  core.write("x");
  assert.throws(() =>
    core.consumeFrame(() => {}, { ...expectations, packetSize: expectations.packetSize - 1 }),
  );
  frame = undefined;
  core.consumeFrame((value) => {
    frame = value;
  }, expectations);
  assert.equal(frame.fullFrame, true);

  core.write("y");
  const ptr = e.term_frame_prepare();
  assert.ok(ptr > 0);
  const token = e.term_frame_token();
  const identity = {
    ...expectations,
    abi: FRAME_ABI,
    coreGeneration: e.term_core_generation(),
    configGeneration: e.term_config_generation(),
    token,
    partition: { baseSlot: 0, slotCapacity: 256, generation: 1 },
  };
  for (const override of [
    { abi: FRAME_ABI + 1 },
    { token: token + 1 },
    { coreGeneration: 999 },
    { configGeneration: 999 },
    { partition: { baseSlot: 0, slotCapacity: 256, generation: 2 } },
  ]) {
    assert.throws(() => parseFramePacket(e.memory.buffer, ptr, { ...identity, ...override }));
  }
  for (const [offset, invalid] of [
    [4, 5],
    [12, 28],
    [12, 0],
    [24, 0xffffffff],
    [28, 0xffffffff],
    [36, 0xffffffff],
    [80, 257],
    [88, 1048577],
    [108, 2],
    [128, 2],
    [140, 3],
    [144, 2049],
    [148, 3],
    [152, 513],
  ]) {
    const copy = e.memory.buffer.slice(0);
    new DataView(copy, ptr).setUint32(offset, invalid, true);
    assert.throws(() => parseFramePacket(copy, ptr, identity), `invalid header offset ${offset}`);
  }
  assert.equal(e.term_frame_prepare(), -2);
  if (renderer === "canvas") {
    const header = new DataView(e.memory.buffer, ptr);
    const requestsPtr = header.getUint32(76, true);
    const textPtr = header.getUint32(84, true);
    assert.ok(header.getUint32(88, true) > 0);
    for (const [address, invalid] of [
      [requestsPtr + 12, 1],
      [requestsPtr + 16, MAX_RUN_TEXT_BYTES + 1],
      [requestsPtr + 20, 4],
    ]) {
      const copy = e.memory.buffer.slice(0);
      new DataView(copy).setUint32(address, invalid, true);
      assert.throws(() => parseFramePacket(copy, ptr, identity), /Canvas/);
    }
    const copy = e.memory.buffer.slice(0);
    new Uint8Array(copy)[textPtr] = 0xff;
    assert.throws(() => parseFramePacket(copy, ptr, identity), /UTF-8/);
  }
  assert.equal(e.term_feed(0), 0);
  assert.equal(e.term_reserve(1), 0);
  assert.equal(e.term_set_renderer(0), 0);
  assert.equal(e.term_set_text_view_enabled(0), 0);
  assert.equal(e.term_snapshot_reserve(8), 0);
  assert.equal(e.bc_font_alloc(65536), 0);
  assert.equal(e.term_resize_canonical(9, 3, 8, 16), 0);
  e.term_deinit();
  assert.equal(e.term_frame_finish(token + 1, 1), -2);
  assert.equal(e.term_frame_token(), 0);
  const replacementPtr = e.term_frame_prepare();
  assert.equal(replacementPtr, ptr, "packet header has core-owned stable storage");
  assert.equal(new DataView(e.memory.buffer, replacementPtr).getUint32(128, true), 1);
  assert.equal(e.term_frame_finish(e.term_frame_token(), 1), 1);
  assert.equal(e.term_frame_finish(token, 1), -2);
  core.write("\x1b[2J\x1b[H\x1b[1;3;4;5;7;9;53;38;2;90;80;70;48;2;10;20;30mA中😀e\u0301");
  core.setSelectionRange({ row: 0, col: 0 }, { row: 0, col: 7 });
  assert.equal(
    core.consumeFrame(() => {}, expectations),
    1,
  );
  core.clearSelection();
  core.write("\x1b[0m\r\nline\r\nline\r\nline\r\nline");
  assert.equal(
    core.consumeFrame(() => {}, expectations),
    1,
  );
  assert.equal(core.scrollRow(0), 1);
  assert.equal(
    core.consumeFrame((packet) => assert.equal(packet.viewportMode, "top"), expectations),
    1,
  );
  const oldGeneration = e.term_core_generation();
  const oldToken = token;
  assert.equal(core.reset(), true);
  assert.equal(e.term_core_generation(), oldGeneration + 1);
  assert.equal(e.term_frame_finish(oldToken, 1), -2);

  // tmux can paint a row by printing a prefix and erasing the rest in the same color.
  core.setGlyphPartition({ baseSlot: 0, slotCapacity: 24, generation: 2 }, 16);
  core.write("\x1b[48;5;238mabc\x1b[K\r\n\x1b[48;2;12;34;56m\x1b[2K");
  const styles = new Uint32Array(25 * 3);
  function checkBackgrounds(packet, firstRow, flags) {
    styles.set(packet.styles, packet.stylesFirst * 3);
    const cells = new DataView(packet.cells.buffer, packet.cells.byteOffset);
    for (let i = 0; i < 16; i++) {
      const id = cells.getUint16(i * CELL_SIZE + 4, true);
      assert.equal(styles[id * 3 + 1], i < 8 ? firstRow : 0x0c2238, "background at cell " + i);
      assert.equal(styles[id * 3 + 2], i < 8 ? flags : 256);
    }
  }
  assert.equal(
    core.consumeFrame((packet) => {
      assert.equal(packet.fullFrame, true);
      checkBackgrounds(packet, 0x444444, 0);
    }, expectations),
    1,
  );
  // Erase over cached text, then exhaust the style cache with new colors.
  for (let blue = 0; blue < 24; blue++) {
    core.write("\x1b[H\x1b[48;2;1;2;" + blue + "m\x1b[2K");
    assert.equal(
      core.consumeFrame((packet) => checkBackgrounds(packet, 0x010200 + blue, 256), expectations),
      1,
    );
  }

  // A full Ghostty grapheme fits in one cell, including when split across feeds.
  core.setTextViewEnabled(true);
  const suffix = "\u{1d167}".repeat(64);
  let foreground, background;
  core.write("\x1b[0m\x1b[2J\x1b[HA");
  core.write(suffix + "Z");
  assert.equal(
    core.consumeFrame((packet) => {
      const text = "A" + suffix + "Z";
      ({ foreground, background } = packet);
      assert.equal(packet.cursorX, 2);
      assert.ok(new TextDecoder().decode(packet.textBytes).startsWith(text));
      if (renderer === "canvas") assert.equal(new TextDecoder().decode(packet.canvasText), text);
    }, expectations),
    1,
  );

  // A mode-only write must repaint even rows that received no text.
  for (const reverse of [true, false]) {
    core.write(reverse ? "\x1b[?5h" : "\x1b[?5l");
    assert.equal(
      core.consumeFrame((packet) => {
        assert.equal(packet.fullFrame, true);
        assert.equal(packet.stylesFirst, 0);
        assert.equal(packet.background, reverse ? foreground : background);
        assert.equal(packet.foreground, reverse ? background : foreground);
        const cells = new DataView(packet.cells.buffer, packet.cells.byteOffset);
        for (let i = 0; i < packet.frameCells; i++) {
          const id = cells.getUint16(i * CELL_SIZE + 4, true);
          assert.equal(packet.styles[id * 3], packet.foreground);
          assert.equal(packet.styles[id * 3 + 1], packet.background);
        }
      }, expectations),
      1,
    );
  }
  core.dispose();
}

// Terminal slot geometry is independent of browser shaping and DPR.
for (const dpr of [1, 2, 4]) {
  const geometry = {
    ...expectations,
    atlas: { columns: 16, tileWidth: 8 * dpr, tileHeight: 16 * dpr },
  };
  const results = [];
  for (const renderer of ["kb-stb", "canvas"]) {
    const core = new TerminalCore({ renderer });
    core._fontFaces = renderer === "kb-stb" ? fontFaces : null;
    core._wasm = (await WebAssembly.instantiate(module, core._createWasmImports())).exports;
    core._wasm.term_bootstrap();
    assert.equal(core._wasm.term_init(8, 3), 1);
    Object.assign(core._state, { cols: 8, rows: 3 });
    await core.setRenderer(renderer);
    core.setGlyphPartition({ baseSlot: 0, slotCapacity: 24, generation: 1 }, 16);
    core.setRenderMetrics({ cellWidth: 8 * dpr, cellHeight: 16 * dpr, fontSize: 15 * dpr });
    const captures = [];
    for (const sample of [
      "=>e\u0301中",
      "\x1b[1m=>e\u0301中",
      "\x1b[3m=>e\u0301中",
      "\x1b[1;3m=>e\u0301中",
    ]) {
      core.write(`\x1b[0m\x1b[2J\x1b[H${sample}`);
      core.consumeFrame((packet) => {
        captures.push({ cells: [...packet.cells], slots: packet.glyphSlotsUsed });
        if (renderer === "canvas") {
          assert.equal(packet.bitmapUploadsCount, 0, "Canvas exports text, never STB pixels");
          assert.ok(packet.canvasRequestsCount > 0);
          const text = new TextDecoder().decode(packet.canvasText);
          assert.ok(text.includes("e\u0301") && text.includes("中"));
          assert.equal(packet.canvasRequests.getUint32(4, true), 2, "ligature run keeps two slots");
        } else {
          assert.equal(packet.canvasRequestsCount, 0);
          assert.equal(packet.canvasTextLen, 0);
          assert.ok(packet.bitmapUploadPixels.some((value) => value > 0));
        }
      }, geometry);
    }
    results.push(captures);
    core.reset();
    core.write("abcdefghijklmnopqrstuvw");
    core.consumeFrame((packet) => assert.equal(packet.glyphSlotsUsed, 23), geometry);
    core.write("\x1b[HZZZZZZZZ");
    core.consumeFrame((packet) => {
      assert.equal(
        packet.cacheMisses,
        1,
        "admission counts one distinct miss, not eight text heads",
      );
      assert.equal(packet.glyphSlotsUsed, 24);
    }, geometry);
    core.write("\x1b[HZZZZZZZZ");
    core.consumeFrame((packet) => {
      assert.equal(packet.cacheMisses, 0, "dirty warm-cache rows cannot evict a full cache");
      assert.equal(packet.glyphSlotsUsed, 24);
      assert.equal(packet.canvasRequestsCount, 0);
      assert.equal(packet.bitmapUploadsCount, 0);
    }, geometry);
    core.dispose();
  }
  assert.deepEqual(results[0], results[1], `shared layout slot geometry at DPR ${dpr}`);
}

const source = await readFile(new URL("../wasm/RenderFrame.zig", import.meta.url), "utf8");
assert.doesNotMatch(source, /@embedFile|gpu_init|gpu_text_backend|grain/);
assert.doesNotMatch(source, /gpu_submit/);
const terminal = await readFile(new URL("../src/Terminal.js", import.meta.url), "utf8");
assert.doesNotMatch(terminal, /_gpuInit/);
assert.ok(
  terminal.indexOf("this._registerTerminal(core, initialLayout)") <
    terminal.indexOf("await this._renderer.initialize("),
);
const sourceRoot = new URL("../src/", import.meta.url);
for (const path of await readdir(sourceRoot, { recursive: true })) {
  if (!path.endsWith(".js") || path === "TerminalCore.js" || path === "FramePacket.js") continue;
  const text = await readFile(new URL(path, sourceRoot), "utf8");
  assert.doesNotMatch(
    text,
    /\._wasm\b|(?<!\/)\b(?:core|host|terminal|this)\??\.wasm\b|WebAssembly|\.memory\.buffer|\.term_/,
    path,
  );
  assert.doesNotMatch(text, /submissionMemory|RendererSubmission|submitWasm/, path);
}
const bridgeSource = await readFile(new URL("TerminalCore.js", sourceRoot), "utf8");
assert.doesNotMatch(bridgeSource, /get wasm\(|gpu_submit/);
const packetSource = await readFile(new URL("FramePacket.js", sourceRoot), "utf8");
assert.doesNotMatch(packetSource, /renderer\.|applyRenderer|WebAssembly/);
console.log("render frame contract passed (ABI v8, browser assets, both text renderers)");
