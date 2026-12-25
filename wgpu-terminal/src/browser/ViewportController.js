// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { RowAdjustment } from "./RowAdjustment.js";
import { SemanticScrollbar } from "./SemanticScrollbar.js";
import { ScrollGestureController } from "./ScrollGestureController.js";
import { ViewportPan } from "./ViewportPan.js";

function devicePixelRatio() {
  const ratio = window.devicePixelRatio;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw new Error("invalid device pixel ratio");
  }
  return ratio;
}

export class ViewportController {
  constructor(options) {
    this.terminalElement = options.terminalElement;
    this.viewport = options.viewport;
    this.screen = options.screen;
    this.isReady = options.isReady;
    this.scrollBottom = options.scrollBottom;
    this.scrollRow = options.scrollRow;
    this.scrollDelta = options.scrollDelta;
    this.inputRows = options.inputRows;
    this.getInputController = options.getInputController;
    this.resizeTerminal = options.resizeTerminal;
    this.onResize = options.onResize || (() => {});
    this.onBeforeResize = options.onBeforeResize || (() => {});
    this.onPanChange = options.onPanChange || (() => {});
    this.scheduleFrame = options.scheduleFrame;
    this.started = false;
    this.resizeScheduled = false;
    this.adjustment = new RowAdjustment();
    this.pan = new ViewportPan();
    this.scrollGesture = new ScrollGestureController({
      getCellHeight: () => this.cssCellMetrics.height,
      getPageSize: () => this.adjustment.pageSize,
      onRows: (rows, context) => this._dispatchInputRows(rows, context),
      consumePixels: (deltaPx) => this._consumePanPixels(deltaPx),
      shouldBlockPanSpill: (remainingPx) =>
        this.adjustment.maximum === 0 || (remainingPx > 0 && this.adjustment.mode === "active"),
      onTouchStateChange: (dragging) => {
        this.pan.setDragging(dragging);
        if (this.pan.active) this._applyPanStyles({ animate: !dragging });
      },
      shouldStopMomentum: (rows, route) =>
        route === 1 &&
        ((rows < 0 && this.adjustment.mode === "top" && !this.pan.clippedTop) ||
          (rows > 0 && this.adjustment.mode === "active" && !this.pan.clippedBottom)),
    });
    this.semanticScrollbar = new SemanticScrollbar({
      element: options.scrollbar,
      thumb: options.scrollbarThumb,
      onRow: (row) => this.scrollToRow(row),
      onDelta: (rows) => this.scrollRows(rows),
      onWheel: (event) => this.scrollWheel(event),
      onInteraction: () => this.cancelMomentum(),
    });

    this.measuredMetrics = this.measureCells();
    this.cssCellMetrics = { ...this.measuredMetrics };
    this.latestPixelViewport = this.nativePixelViewport();
  }

  measureCells() {
    const probe = document.createElement("span");
    probe.textContent = "MMMMMMMMMM";
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;font:inherit";
    this.viewport.append(probe);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    return {
      width: Math.max(1, rect.width / 10),
      height: Math.max(1, rect.height),
    };
  }

  remeasureCells() {
    Object.assign(this.measuredMetrics, this.measureCells());
  }

  nativePixelViewport(entry) {
    const box = entry?.devicePixelContentBoxSize;
    const size = Array.isArray(box) ? box[0] : box;
    if (size) {
      return {
        width: Math.max(1, Math.round(size.inlineSize)),
        height: Math.max(1, Math.round(size.blockSize)),
      };
    }
    const rect = this.screen.getBoundingClientRect();
    const scale = devicePixelRatio();
    return {
      width: Math.max(1, Math.round(rect.width * scale)),
      height: Math.max(1, Math.round(rect.height * scale)),
    };
  }

  physicalLayout(pixelViewport = this.latestPixelViewport) {
    const scaleX = pixelViewport.width / Math.max(1, this.screen.clientWidth);
    const scaleY = pixelViewport.height / Math.max(1, this.screen.clientHeight);
    const rasterScale = devicePixelRatio();
    const cellWidth = Math.max(
      1,
      Math.min(pixelViewport.width, Math.round(this.measuredMetrics.width * rasterScale)),
    );
    const cellHeight = Math.max(
      1,
      Math.min(pixelViewport.height, Math.round(this.measuredMetrics.height * rasterScale)),
    );
    const fontSize = Math.max(
      1,
      Math.round(parseFloat(getComputedStyle(this.terminalElement).fontSize) * rasterScale),
    );
    const cols = Math.max(1, Math.floor(pixelViewport.width / cellWidth));
    const rows = Math.max(1, Math.floor(pixelViewport.height / cellHeight));
    if (cols * cellWidth > pixelViewport.width || rows * cellHeight > pixelViewport.height) {
      throw new Error("physical layout exceeds viewport");
    }
    return { cols, rows, cellWidth, cellHeight, fontSize, scaleX, scaleY };
  }

  get dimensions() {
    const { cols, rows } = this.physicalLayout(
      this.latestPixelViewport ?? this.nativePixelViewport(),
    );
    return { cols, rows };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.resizeObserver = new ResizeObserver((entries) => {
      this.latestPixelViewport = this.nativePixelViewport(entries[0]);
      this._scheduleResize();
    });
    try {
      this.resizeObserver.observe(this.screen, { box: "device-pixel-content-box" });
    } catch {
      this.resizeObserver.observe(this.screen);
    }
  }

  resize(pixelViewport = this.nativePixelViewport()) {
    if (!this.isReady()) return null;
    this.cancelScrollGesture();
    this.onBeforeResize();
    this.latestPixelViewport = pixelViewport;
    const layout = this.physicalLayout(pixelViewport);
    this.cssCellMetrics.width = layout.cellWidth / layout.scaleX;
    this.cssCellMetrics.height = layout.cellHeight / layout.scaleY;
    this._applyCssCellMetrics();
    if (this.pan.active) {
      this.pan.followCursor({
        cellHeight: this.cssCellMetrics.height,
        rows: layout.rows,
      });
      this._applyPanStyles({ animate: false });
    }
    this.semanticScrollbar.render(this._scrollbarAdjustment());
    if (!this.resizeTerminal(layout, pixelViewport)) {
      throw new Error("terminal resize failed");
    }
    this.onResize({ cols: layout.cols, rows: layout.rows });
    this.onPanChange();
    this.scheduleFrame();
    return layout;
  }

  _applyCssCellMetrics() {
    this.terminalElement.style.setProperty("--cell-width", `${this.cssCellMetrics.width}px`);
    this.terminalElement.style.setProperty("--cell-height", `${this.cssCellMetrics.height}px`);
    this.viewport.style.setProperty("--cell-width", `${this.cssCellMetrics.width}px`);
    this.viewport.style.setProperty("--cell-height", `${this.cssCellMetrics.height}px`);
  }

  _scrollbarAdjustment() {
    return this.pan.projectAdjustment(this.adjustment, this.cssCellMetrics.height);
  }

  _applyPanStyles({ animate = true } = {}) {
    if (this.pan.active) {
      this.viewport.style.setProperty("--viewport-stage-height", `${this.pan.fullHeight}px`);
      this.viewport.style.setProperty("--viewport-pan-y", `${this.pan.offsetPx}px`);
      this.viewport.dataset.panActive = "true";
      this.viewport.dataset.panAnimated = animate && !this.pan.isDragging ? "true" : "false";
      this.viewport.dataset.panClippedTop = this.pan.clippedTop ? "true" : "false";
      this.viewport.dataset.panClippedBottom = this.pan.clippedBottom ? "true" : "false";
    } else {
      this.viewport.style.removeProperty("--viewport-stage-height");
      this.viewport.style.setProperty("--viewport-pan-y", "0px");
      delete this.viewport.dataset.panActive;
      this.viewport.dataset.panAnimated = animate ? "true" : "false";
      delete this.viewport.dataset.panClippedTop;
      delete this.viewport.dataset.panClippedBottom;
    }
  }

  _notifyPanChanged({ animate = true, revealScrollbar = false } = {}) {
    this._applyPanStyles({ animate });
    this.semanticScrollbar.render(this._scrollbarAdjustment());
    if (revealScrollbar) this.semanticScrollbar.reveal();
    this.getInputController()?.sync();
    this.onPanChange();
  }

  _consumePanPixels(deltaPx) {
    if (!this.pan.active) {
      return { consumedPx: 0, remainingPx: deltaPx, changed: false };
    }
    const result = this.pan.consumeDeltaPx(deltaPx, this.adjustment.mode);
    if (result.changed) {
      this._notifyPanChanged({ animate: false, revealScrollbar: true });
    }
    return result;
  }

  get panState() {
    return {
      active: this.pan.active,
      offsetPx: this.pan.offsetPx,
      maxOffsetPx: this.pan.maxOffsetPx,
      visibleHeight: this.pan.visibleHeight,
      fullHeight: this.pan.fullHeight,
      clippedTop: this.pan.clippedTop,
      clippedBottom: this.pan.clippedBottom,
    };
  }

  visualBottomPx() {
    const cssHeight = this.pan.active ? this.pan.fullHeight : this.screen.clientHeight;
    const scaleY = this.latestPixelViewport.height / Math.max(1, cssHeight);
    return this.pan.visualBottomPx(scaleY, this.latestPixelViewport.height);
  }

  setOcclusion(occlusion) {
    const wasActive = this.pan.active;
    const changed = this.pan.setOcclusion(occlusion);
    const followed = this.pan.followCursor({
      cellHeight: this.cssCellMetrics.height,
      rows: this.adjustment.pageSize,
    });
    if (changed || followed || wasActive !== this.pan.active) {
      this._notifyPanChanged({ animate: !this.pan.isDragging });
    }
    return this.panState;
  }

  reengagePanFollow() {
    if (!this.pan.active) return false;
    const hadManual = this.pan.reengageFollow();
    const followed = this.pan.followCursor({
      cellHeight: this.cssCellMetrics.height,
      rows: this.adjustment.pageSize,
    });
    if (hadManual || followed) {
      this._notifyPanChanged({ animate: true });
      return true;
    }
    return false;
  }

  resetPanTracking() {
    this.pan.resetTracking();
  }

  submitFrameMetadata(metadata) {
    this.adjustment.applyFrame(metadata);
    this.scrollGesture.viewportChanged(this.adjustment.mode);
    const followed = this.pan.followCursor({
      cursorY: metadata.cursorY,
      cursorVisible: (metadata.cursorFlags & 1) !== 0,
      viewportMode: metadata.viewportMode,
      cellHeight: this.cssCellMetrics.height,
      rows: metadata.rows,
    });
    if (followed) {
      this._notifyPanChanged({ animate: !this.pan.isDragging });
    } else {
      this.semanticScrollbar.render(this._scrollbarAdjustment());
      this.getInputController()?.sync();
    }
    return metadata;
  }

  scrollToRow(row) {
    this.cancelMomentum();
    if (!Number.isFinite(row)) return false;
    if (this.pan.active) {
      const resolved = this.pan.resolveVirtualRow(row, this.adjustment, this.cssCellMetrics.height);
      const panChanged = this.pan.setOffsetPx(resolved.offsetPx, true);
      let scrolled = false;
      if (this.adjustment.maximum > 0) {
        scrolled = resolved.scrollBottom ? this.scrollBottom() : this.scrollRow(resolved.scrollRow);
      }
      if (!panChanged && !scrolled) return false;
      this._notifyPanChanged({ animate: false, revealScrollbar: true });
      if (scrolled) this.scheduleFrame(true);
      return true;
    }
    if (this.adjustment.maximum === 0) return false;
    const target = Math.max(0, Math.min(this.adjustment.maximum, Math.round(row)));
    const result =
      target === this.adjustment.maximum ? this.scrollBottom() : this.scrollRow(target);
    if (!result) return false;
    this.semanticScrollbar.reveal();
    this.scheduleFrame(true);
    return true;
  }

  scrollRows(rows) {
    this.cancelMomentum();
    if (!Number.isFinite(rows)) return false;
    if (this.pan.active) {
      const currentVirtual =
        this.adjustment.value + this.pan.offsetPx / Math.max(1, this.cssCellMetrics.height);
      return this.scrollToRow(currentVirtual + rows);
    }
    if (this.adjustment.maximum === 0) return false;
    const delta = Math.max(-0x80000000, Math.min(0x7fffffff, Math.trunc(rows)));
    if (delta === 0) return false;
    if (!this.scrollDelta(delta)) return false;
    this.semanticScrollbar.reveal();
    this.scheduleFrame(true);
    return true;
  }

  _dispatchInputRows(rows, context) {
    if (!Number.isFinite(rows) || rows === 0) return 0;
    const delta = Math.max(-0x80000000, Math.min(0x7fffffff, Math.trunc(rows)));
    if (delta === 0) return 0;
    const routeName = this.inputRows(delta, context);
    const route = { viewport: 1, mouse: 2, keys: 3 }[routeName] ?? 0;
    if (route < 1 || route > 3) return 0;
    if (route === 1) this.semanticScrollbar.reveal();
    this.scheduleFrame(true);
    return route;
  }

  scrollWheel(event, context) {
    return this.scrollGesture.wheel(event, context);
  }

  beginTouchScroll(y) {
    this.scrollGesture.beginTouch(y);
  }

  updateTouchScroll(y, context) {
    return this.scrollGesture.moveTouch(y, context);
  }

  endTouchScroll(y, context) {
    return this.scrollGesture.endTouch(y, context);
  }

  cancelTouchScroll() {
    this.scrollGesture.cancelTouch();
  }

  cancelMomentum() {
    this.scrollGesture.cancelMomentum();
  }

  cancelScrollGesture() {
    this.scrollGesture.cancel();
  }

  _scheduleResize() {
    if (this.resizeScheduled) return;
    this.resizeScheduled = true;
    requestAnimationFrame(() => {
      this.resizeScheduled = false;
      if (!this.started || !this.latestPixelViewport) return;
      this.resize(this.latestPixelViewport);
    });
  }

  dispose() {
    this.started = false;
    this.resizeScheduled = false;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.scrollGesture.dispose();
    this.semanticScrollbar.dispose();
  }
}
