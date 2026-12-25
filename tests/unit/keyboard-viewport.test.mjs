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
// Normal Android keyboard
assert.deepEqual(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 524, vvOffsetTop: 0, vvScale: 1 }),
  { open: true, keyboardHeight: 320, vvTop: 0, vvHeight: 524, bottomInset: 320 },
);
// iOS Safari with non-zero visualViewport.offsetTop
assert.deepEqual(
  computeKeyboardMetrics({ layoutHeight: 844, vvHeight: 524, vvOffsetTop: 80, vvScale: 1 }),
  { open: true, keyboardHeight: 320, vvTop: 80, vvHeight: 524, bottomInset: 240 },
);

console.log("keyboard-viewport: ok");
