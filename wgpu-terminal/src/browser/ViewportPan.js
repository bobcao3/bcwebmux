// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const EPSILON_PX = 0.5;
const SNAP_EPSILON_PX = 0.25;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Tracks a vertically clipped pan window over a full-height terminal stage
 * so mobile virtual keyboards can keep the cursor visible without resizing
 * (WINCHing) the terminal grid.
 */
export class ViewportPan {
  constructor() {
    this.visibleHeight = null;
    this.fullHeight = null;
    this.offsetPx = 0;
    this.manualOverride = false;
    this.hasTrackedVisibleCursor = false;
    this.isDragging = false;
    this.lastCursorY = null;
    this.lastCursorVisible = false;
    this.lastViewportMode = "active";
    this.lastRows = 0;
  }

  get active() {
    return (
      this.visibleHeight !== null &&
      this.fullHeight !== null &&
      this.fullHeight > this.visibleHeight + EPSILON_PX
    );
  }

  get maxOffsetPx() {
    return this.active ? Math.max(0, this.fullHeight - this.visibleHeight) : 0;
  }

  get clippedTop() {
    return this.active && this.offsetPx > EPSILON_PX;
  }

  get clippedBottom() {
    return this.active && this.maxOffsetPx - this.offsetPx > EPSILON_PX;
  }

  setOcclusion(options) {
    const visibleHeight =
      options && Number.isFinite(options.visibleHeight) && options.visibleHeight > 0
        ? options.visibleHeight
        : null;
    const fullHeight =
      options && Number.isFinite(options.fullHeight) && options.fullHeight > 0
        ? options.fullHeight
        : null;
    const prevActive = this.active;
    const prevVisible = this.visibleHeight;
    const prevFull = this.fullHeight;
    const prevOffset = this.offsetPx;

    if (
      visibleHeight === null ||
      fullHeight === null ||
      !(fullHeight > visibleHeight + EPSILON_PX)
    ) {
      this.visibleHeight = null;
      this.fullHeight = null;
      this.offsetPx = 0;
      this.manualOverride = false;
      this.hasTrackedVisibleCursor = false;
      this.isDragging = false;
    } else {
      this.visibleHeight = visibleHeight;
      this.fullHeight = fullHeight;
      if (!prevActive) {
        this.manualOverride = false;
        this.hasTrackedVisibleCursor = false;
      }
      this.offsetPx = clamp(this.offsetPx, 0, this.maxOffsetPx);
    }

    return (
      prevActive !== this.active ||
      prevVisible !== this.visibleHeight ||
      prevFull !== this.fullHeight ||
      Math.abs(prevOffset - this.offsetPx) > SNAP_EPSILON_PX
    );
  }

  resetTracking() {
    this.manualOverride = false;
    this.hasTrackedVisibleCursor = false;
  }

  reengageFollow() {
    const wasManual = this.manualOverride;
    this.manualOverride = false;
    return wasManual;
  }

  setDragging(dragging) {
    this.isDragging = Boolean(dragging);
  }

  setOffsetPx(value, manual = false) {
    if (!this.active || !Number.isFinite(value)) return false;
    const next = clamp(value, 0, this.maxOffsetPx);
    if (manual) this.manualOverride = true;
    if (Math.abs(next - this.offsetPx) <= SNAP_EPSILON_PX) {
      this.offsetPx = next === 0 || next === this.maxOffsetPx ? next : this.offsetPx;
      return false;
    }
    this.offsetPx = next;
    return true;
  }

  recordCursor({ cursorY, cursorVisible, viewportMode, rows }) {
    this.lastCursorY = cursorY ?? null;
    this.lastCursorVisible = Boolean(cursorVisible);
    this.lastViewportMode = viewportMode || "active";
    if (Number.isFinite(rows) && rows > 0) this.lastRows = rows;
  }

  followCursor({
    cursorY = this.lastCursorY,
    cursorVisible = this.lastCursorVisible,
    viewportMode = this.lastViewportMode,
    cellHeight,
    rows = this.lastRows,
  } = {}) {
    this.recordCursor({ cursorY, cursorVisible, viewportMode, rows });
    if (!this.active || this.manualOverride || !(cellHeight > 0)) return false;
    if (viewportMode !== "active" || cursorY == null || cursorY === 0xffff || cursorY < 0) {
      return false;
    }
    if (cursorVisible) {
      this.hasTrackedVisibleCursor = true;
    } else if (this.hasTrackedVisibleCursor || cursorY === 0) {
      // Hold steady across transient cursor hides during redraws, and do not
      // force-shift when an app parks a hidden cursor at row 0.
      return false;
    }

    const visibleHeight = this.visibleHeight;
    const maxOffset = this.maxOffsetPx;
    const clampedRow = rows > 0 ? Math.min(rows - 1, cursorY) : cursorY;
    const cursorTop = clampedRow * cellHeight;
    const cursorBottom = (clampedRow + 1) * cellHeight;
    // Guarantee the hysteresis band stays non-empty even with a tall landscape keyboard.
    const margin = Math.max(0, Math.min(cellHeight, Math.floor((visibleHeight - cellHeight) / 2)));

    let next = this.offsetPx;
    if (cursorBottom + margin > next + visibleHeight) {
      next = cursorBottom + margin - visibleHeight;
    } else if (cursorTop - margin < next) {
      next = cursorTop - margin;
    }
    next = clamp(next, 0, maxOffset);
    if (Math.abs(next - this.offsetPx) <= SNAP_EPSILON_PX) return false;
    this.offsetPx = next;
    return true;
  }

  /**
   * Consumes vertical gesture pixels into the pan offset before chaining to
   * Ghostty scrollback / application wheel.
   *
   * Positive deltaPx moves the viewport downward (finger swipes up, revealing
   * lower rows); negative deltaPx moves upward (finger swipes down, revealing
   * higher rows).
   */
  consumeDeltaPx(deltaPx, viewportMode = "active") {
    if (!this.active || !Number.isFinite(deltaPx) || deltaPx === 0) {
      return { consumedPx: 0, remainingPx: deltaPx || 0, changed: false };
    }
    if (deltaPx < 0) {
      if (this.offsetPx <= 0) {
        return { consumedPx: 0, remainingPx: deltaPx, changed: false };
      }
      const next = Math.max(0, this.offsetPx + deltaPx);
      const consumedPx = next - this.offsetPx;
      this.offsetPx = next;
      this.manualOverride = true;
      return {
        consumedPx,
        remainingPx: deltaPx - consumedPx,
        changed: consumedPx !== 0,
      };
    }
    if (viewportMode !== "active") {
      return { consumedPx: 0, remainingPx: deltaPx, changed: false };
    }
    const maxOffset = this.maxOffsetPx;
    if (this.offsetPx >= maxOffset) {
      return { consumedPx: 0, remainingPx: deltaPx, changed: false };
    }
    const next = Math.min(maxOffset, this.offsetPx + deltaPx);
    const consumedPx = next - this.offsetPx;
    this.offsetPx = next;
    this.manualOverride = true;
    return {
      consumedPx,
      remainingPx: deltaPx - consumedPx,
      changed: consumedPx !== 0,
    };
  }

  projectAdjustment(adjustment, cellHeight) {
    if (!adjustment || !this.active || !(cellHeight > 0)) return adjustment;
    const maxPanRows = this.maxOffsetPx / cellHeight;
    if (!(maxPanRows > 0)) return adjustment;
    const panRows = this.offsetPx / cellHeight;
    const maximum = adjustment.maximum + maxPanRows;
    const value = clamp(adjustment.value + panRows, 0, maximum);
    const pageSize = Math.max(1, adjustment.pageSize - maxPanRows);
    const mode = value <= 0.01 ? "top" : value >= maximum - 0.01 ? "active" : "pinned";
    return {
      mode,
      value,
      upper: adjustment.upper,
      pageSize,
      maximum,
    };
  }

  resolveVirtualRow(virtualRow, adjustment, cellHeight) {
    if (!adjustment || !this.active || !(cellHeight > 0)) {
      const maximum = adjustment?.maximum ?? 0;
      const target = clamp(Math.round(virtualRow), 0, maximum);
      return { scrollRow: target, scrollBottom: target === maximum, offsetPx: 0 };
    }
    const maxPanRows = this.maxOffsetPx / cellHeight;
    const totalMaximum = adjustment.maximum + maxPanRows;
    const clamped = clamp(virtualRow, 0, totalMaximum);
    if (clamped <= adjustment.maximum) {
      const target = clamp(Math.round(clamped), 0, adjustment.maximum);
      return {
        scrollRow: target,
        scrollBottom: target === adjustment.maximum,
        offsetPx: 0,
      };
    }
    const panRows = clamped - adjustment.maximum;
    return {
      scrollRow: adjustment.maximum,
      scrollBottom: true,
      offsetPx: clamp(panRows * cellHeight, 0, this.maxOffsetPx),
    };
  }

  visualBottomPx(scaleY, canvasHeight) {
    if (!this.active || !(scaleY > 0) || !(canvasHeight > 0)) return null;
    return clamp(Math.round((this.offsetPx + this.visibleHeight) * scaleY), 0, canvasHeight);
  }
}
