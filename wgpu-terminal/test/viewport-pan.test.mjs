// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { ViewportPan } from "../src/browser/ViewportPan.js";
import { ScrollGestureController } from "../src/browser/ScrollGestureController.js";
import { ProgressOverlay } from "../src/browser/render/ProgressOverlay.js";

// 1. ViewportPan cursor-following, deadzone, and clamping
{
  const pan = new ViewportPan();
  assert.equal(pan.active, false);
  assert.equal(pan.maxOffsetPx, 0);
  assert.equal(pan.visualBottomPx(2, 1408), null);

  // Full height 704px (44 rows * 16px), visible height 384px (24 rows * 16px) -> maxOffset 320px
  assert.equal(pan.setOcclusion({ visibleHeight: 384, fullHeight: 704 }), true);
  assert.equal(pan.active, true);
  assert.equal(pan.maxOffsetPx, 320);

  // Cursor near top (row 2): should not shift
  assert.equal(
    pan.followCursor({
      cursorY: 2,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 0);
  assert.equal(pan.clippedTop, false);
  assert.equal(pan.clippedBottom, true);
  assert.equal(pan.visualBottomPx(2, 1408), 768);

  // Cursor near bottom (row 40): bottom=656, +16 margin=672 -> shift=672-384=288
  assert.equal(
    pan.followCursor({
      cursorY: 40,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    true,
  );
  assert.equal(pan.offsetPx, 288);
  assert.equal(pan.clippedTop, true);
  assert.equal(pan.clippedBottom, true);
  assert.equal(pan.visualBottomPx(2, 1408), (288 + 384) * 2);

  // Cursor at very last row (row 43): clamped to maxOffsetPx (320)
  assert.equal(
    pan.followCursor({
      cursorY: 43,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    true,
  );
  assert.equal(pan.offsetPx, 320);
  assert.equal(pan.clippedTop, true);
  assert.equal(pan.clippedBottom, false);
  assert.equal(pan.visualBottomPx(2, 1408), 1408);

  // Deadzone: cursor moves up inside visible window (row 25 -> top=400, 400-16=384 >= 320) -> steady
  assert.equal(
    pan.followCursor({
      cursorY: 25,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 320);

  // Cursor crosses top margin (row 20 -> top=320, 320-16=304 < 320) -> pans back down to 304
  assert.equal(
    pan.followCursor({
      cursorY: 20,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    true,
  );
  assert.equal(pan.offsetPx, 304);

  // Transient hidden cursor during redraw holds offset steady
  assert.equal(
    pan.followCursor({
      cursorY: 0,
      cursorVisible: false,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 304);

  // Scrolled into scrollback holds offset steady
  assert.equal(
    pan.followCursor({
      cursorY: 0xffff,
      cursorVisible: false,
      viewportMode: "pinned",
      cellHeight: 16,
      rows: 44,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 304);

  // Keyboard closes -> resets cleanly
  assert.equal(pan.setOcclusion(null), true);
  assert.equal(pan.active, false);
  assert.equal(pan.offsetPx, 0);
}

// 2. Tiny landscape visible height must not oscillate
{
  const pan = new ViewportPan();
  pan.setOcclusion({ visibleHeight: 24, fullHeight: 320 });
  pan.followCursor({
    cursorY: 10,
    cursorVisible: true,
    viewportMode: "active",
    cellHeight: 16,
    rows: 20,
  });
  const firstOffset = pan.offsetPx;
  assert.ok(10 * 16 >= firstOffset && 11 * 16 <= firstOffset + 24);
  // Second identical followCursor call must be stable (no oscillation)
  assert.equal(
    pan.followCursor({
      cursorY: 10,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 20,
    }),
    false,
  );
  assert.equal(pan.offsetPx, firstOffset);
}

// 3. Persistently hidden cursor behavior (fake-cursor TUIs)
{
  const pan = new ViewportPan();
  pan.setOcclusion({ visibleHeight: 320, fullHeight: 640 });
  // Hidden at row 0 stays at 0
  assert.equal(
    pan.followCursor({
      cursorY: 0,
      cursorVisible: false,
      viewportMode: "active",
      cellHeight: 16,
      rows: 40,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 0);

  // Hidden at row 38 (e.g. Ink/CLI TUI leaving cursor at prompt line) shifts into view
  assert.equal(
    pan.followCursor({
      cursorY: 38,
      cursorVisible: false,
      viewportMode: "active",
      cellHeight: 16,
      rows: 40,
    }),
    true,
  );
  assert.equal(pan.offsetPx, 320);
}

// 4. Touch drag chaining & manual override / reengage
{
  const pan = new ViewportPan();
  pan.setOcclusion({ visibleHeight: 384, fullHeight: 704 });
  pan.followCursor({
    cursorY: 43,
    cursorVisible: true,
    viewportMode: "active",
    cellHeight: 16,
    rows: 44,
  });
  assert.equal(pan.offsetPx, 320);

  // Finger moves down (deltaPx < 0) by 100px: consumed entirely by pan
  let res = pan.consumeDeltaPx(-100, "active");
  assert.deepEqual(res, { consumedPx: -100, remainingPx: 0, changed: true });
  assert.equal(pan.offsetPx, 220);
  assert.equal(pan.manualOverride, true);

  // While manualOverride is active, background output does not yank pane back
  assert.equal(
    pan.followCursor({
      cursorY: 43,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    false,
  );
  assert.equal(pan.offsetPx, 220);

  // Finger drags down another 300px: consumes remaining 220px, spills -80px into scrollback
  res = pan.consumeDeltaPx(-300, "active");
  assert.deepEqual(res, { consumedPx: -220, remainingPx: -80, changed: true });
  assert.equal(pan.offsetPx, 0);

  // While pinned in scrollback, finger dragging up (deltaPx > 0) goes to scrollback first
  res = pan.consumeDeltaPx(64, "pinned");
  assert.deepEqual(res, { consumedPx: 0, remainingPx: 64, changed: false });
  assert.equal(pan.offsetPx, 0);

  // Once back at active bottom, finger dragging up pans offsetPx forward
  res = pan.consumeDeltaPx(150, "active");
  assert.deepEqual(res, { consumedPx: 150, remainingPx: 0, changed: true });
  assert.equal(pan.offsetPx, 150);

  // User types -> reengage snaps back to cursor at row 43
  assert.equal(pan.reengageFollow(), true);
  assert.equal(
    pan.followCursor({
      cursorY: 43,
      cursorVisible: true,
      viewportMode: "active",
      cellHeight: 16,
      rows: 44,
    }),
    true,
  );
  assert.equal(pan.offsetPx, 320);
}

// 5. Unified scrollbar projection & resolution
{
  const pan = new ViewportPan();
  pan.setOcclusion({ visibleHeight: 384, fullHeight: 704 }); // 20 rows max pan
  pan.setOffsetPx(160, false); // 10 rows pan
  const adjustment = { mode: "active", value: 100, upper: 144, pageSize: 44, maximum: 100 };
  const projected = pan.projectAdjustment(adjustment, 16);
  assert.equal(projected.upper, 144);
  assert.equal(projected.pageSize, 24);
  assert.equal(projected.maximum, 120);
  assert.equal(projected.value, 110);
  assert.equal(projected.mode, "pinned");

  assert.deepEqual(pan.resolveVirtualRow(50, adjustment, 16), {
    scrollRow: 50,
    scrollBottom: false,
    offsetPx: 0,
  });
  assert.deepEqual(pan.resolveVirtualRow(115, adjustment, 16), {
    scrollRow: 100,
    scrollBottom: true,
    offsetPx: 240,
  });
}

// 6. ScrollGestureController blocks spill into alt-screen TUIs after panning
{
  const pan = new ViewportPan();
  pan.setOcclusion({ visibleHeight: 384, fullHeight: 704 });
  pan.setOffsetPx(64, false);
  const dispatched = [];
  const gesture = new ScrollGestureController({
    getCellHeight: () => 16,
    getPageSize: () => 44,
    onRows: (rows) => {
      dispatched.push(rows);
      return 2;
    },
    consumePixels: (deltaPx) => pan.consumeDeltaPx(deltaPx, "active"),
    shouldBlockPanSpill: () => true, // alt-screen: maximum === 0
  });
  gesture.beginTouch(200, 0);
  // Drag down 120px (deltaPx = -120): consumes 64px pan, blocks remaining -56px spill
  assert.equal(gesture.moveTouch(320, {}, 16), true);
  assert.equal(pan.offsetPx, 0);
  assert.deepEqual(dispatched, []);
  gesture.cancelTouch();
}

// 7. ProgressOverlay bottomEdge uniform slot
{
  const overlay = new ProgressOverlay();
  overlay.set({ state: "working", progress: 50 });
  const fakeRenderer = {
    canvas: { width: 780, height: 1408 },
    pixelScaleX: 2,
    pixelScaleY: 2,
    physicalCellHeight: 32,
  };
  let uniforms = overlay.uniforms(100, fakeRenderer);
  assert.equal(uniforms[15], 1408);

  assert.equal(overlay.setBottomEdge(768), true);
  assert.equal(overlay.setBottomEdge(768), false);
  uniforms = overlay.uniforms(116, fakeRenderer);
  assert.equal(uniforms[15], 768);

  // Clamps above canvas height
  assert.equal(overlay.setBottomEdge(2000), true);
  uniforms = overlay.uniforms(132, fakeRenderer);
  assert.equal(uniforms[15], 1408);

  // Reset returns to canvas height
  assert.equal(overlay.setBottomEdge(null), true);
  uniforms = overlay.uniforms(148, fakeRenderer);
  assert.equal(uniforms[15], 1408);
}

console.log("viewport-pan: ok");
