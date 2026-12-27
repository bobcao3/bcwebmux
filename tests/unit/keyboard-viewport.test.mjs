// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import {
  computeKeyboardMetrics,
  normalizeKeyboardViewportMode,
} from "../../web/KeyboardViewport.js";

assert.equal(normalizeKeyboardViewportMode(undefined), "pan");
assert.equal(normalizeKeyboardViewportMode("pan"), "pan");
assert.equal(normalizeKeyboardViewportMode("resize"), "resize");
assert.equal(normalizeKeyboardViewportMode("invalid"), "pan");

// Sub-threshold noise ignored
assert.equal(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 820, vvOffsetTop: 0, vvScale: 1 }).open,
  false,
);
// Pinch zoom ignored
assert.equal(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 500, vvOffsetTop: 0, vvScale: 1.5 }).open,
  false,
);
// Normal Android keyboard (visual-viewport shrink only)
assert.deepEqual(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 524, vvOffsetTop: 0, vvScale: 1 }),
  {
    open: true,
    layoutShrunk: false,
    keyboardHeight: 320,
    vvTop: 0,
    vvHeight: 524,
    bottomInset: 320,
  },
);
// iOS Safari with non-zero visualViewport.offsetTop
assert.deepEqual(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 524, vvOffsetTop: 80, vvScale: 1 }),
  {
    open: true,
    layoutShrunk: false,
    keyboardHeight: 320,
    vvTop: 80,
    vvHeight: 524,
    bottomInset: 240,
  },
);
// Layout-viewport shrink (e.g. Firefox Android fullscreen PWA)
assert.deepEqual(
  computeKeyboardMetrics({
    layoutHeight: 612,
    vvHeight: 612,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 908,
  }),
  {
    open: true,
    layoutShrunk: true,
    keyboardHeight: 296,
    vvTop: 0,
    vvHeight: 612,
    bottomInset: 0,
  },
);
// Landscape layout-viewport shrink uses the 25% baseline threshold
assert.deepEqual(
  computeKeyboardMetrics({
    layoutHeight: 234,
    vvHeight: 234,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 414,
  }),
  {
    open: true,
    layoutShrunk: true,
    keyboardHeight: 180,
    vvTop: 0,
    vvHeight: 234,
    bottomInset: 0,
  },
);
// Dynamic toolbar shrink stays below the layout-shrink threshold
assert.deepEqual(
  computeKeyboardMetrics({
    layoutHeight: 803,
    vvHeight: 803,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 908,
  }),
  {
    open: false,
    layoutShrunk: false,
    keyboardHeight: 0,
    vvTop: 0,
    vvHeight: 803,
    bottomInset: 0,
  },
);
// Hysteresis keeps layout-shrink active while the keyboard finishes closing
assert.deepEqual(
  computeKeyboardMetrics({
    layoutHeight: 820,
    vvHeight: 820,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 908,
    wasLayoutShrunk: true,
  }),
  {
    open: true,
    layoutShrunk: true,
    keyboardHeight: 88,
    vvTop: 0,
    vvHeight: 820,
    bottomInset: 0,
  },
);
assert.equal(
  computeKeyboardMetrics({
    layoutHeight: 908,
    vvHeight: 908,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 908,
    wasLayoutShrunk: true,
  }).open,
  false,
);
// Mixed layout + visual shrink puts only the visual remainder in bottomInset
assert.deepEqual(
  computeKeyboardMetrics({
    layoutHeight: 700,
    vvHeight: 600,
    vvOffsetTop: 0,
    vvScale: 1,
    baselineHeight: 900,
  }),
  {
    open: true,
    layoutShrunk: true,
    keyboardHeight: 300,
    vvTop: 0,
    vvHeight: 600,
    bottomInset: 100,
  },
);
// Pinch zoom is ignored even when a layout baseline is provided
assert.equal(
  computeKeyboardMetrics({
    layoutHeight: 612,
    vvHeight: 612,
    vvOffsetTop: 0,
    vvScale: 1.5,
    baselineHeight: 908,
  }).open,
  false,
);

console.log("keyboard-viewport: ok");
