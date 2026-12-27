// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

const KEYBOARD_THRESHOLD_PX = 36;
// Above Firefox Android's ~105px dynamic toolbar, below portrait soft keyboards.
const LAYOUT_SHRINK_THRESHOLD_PX = 120;
const LAYOUT_SHRINK_MIN_RATIO = 0.25;
const LAYOUT_MATCH_EPSILON_PX = 1;
const PINCH_ZOOM_EPSILON = 0.01;
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isEditableElement(element) {
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return !element.disabled && !element.readOnly;
  if (tag === "INPUT") {
    const type = (element.type || "text").toLowerCase();
    return !element.disabled && !element.readOnly && !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

function defaultIsMobileViewport() {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches) return true;
  return /Android|iPhone|iPad|iPod/i.test(window.navigator?.userAgent || "");
}

export function normalizeKeyboardViewportMode(value) {
  return value === "resize" ? "resize" : "pan";
}

export function computeKeyboardMetrics({
  layoutHeight,
  vvHeight,
  vvOffsetTop = 0,
  vvScale = 1,
  baselineHeight = null,
  wasLayoutShrunk = false,
  thresholdPx = KEYBOARD_THRESHOLD_PX,
  layoutShrinkThresholdPx = LAYOUT_SHRINK_THRESHOLD_PX,
}) {
  const validLayoutHeight = Number.isFinite(layoutHeight) && layoutHeight > 0 ? layoutHeight : 0;
  if (
    validLayoutHeight === 0 ||
    !Number.isFinite(vvHeight) ||
    vvHeight <= 0 ||
    Math.abs((vvScale ?? 1) - 1) > PINCH_ZOOM_EPSILON
  ) {
    return {
      open: false,
      layoutShrunk: false,
      keyboardHeight: 0,
      vvTop: 0,
      vvHeight: validLayoutHeight,
      bottomInset: 0,
    };
  }
  const safeTop = Math.max(0, Number.isFinite(vvOffsetTop) ? vvOffsetTop : 0);
  const clampedVvHeight = Math.min(layoutHeight, vvHeight);
  const visualOcclusion = Math.max(0, layoutHeight - clampedVvHeight);
  const rawLayoutShrink =
    Number.isFinite(baselineHeight) && baselineHeight > layoutHeight
      ? baselineHeight - layoutHeight
      : 0;
  const enterThreshold =
    Number.isFinite(baselineHeight) && baselineHeight > 0
      ? Math.min(
          layoutShrinkThresholdPx,
          Math.max(thresholdPx, Math.round(baselineHeight * LAYOUT_SHRINK_MIN_RATIO)),
        )
      : layoutShrinkThresholdPx;
  const layoutShrunk = rawLayoutShrink >= (wasLayoutShrunk ? thresholdPx : enterThreshold);
  const hasVisualShrink = visualOcclusion >= thresholdPx;
  if (!hasVisualShrink && !layoutShrunk) {
    return {
      open: false,
      layoutShrunk: false,
      keyboardHeight: 0,
      vvTop: 0,
      vvHeight: layoutHeight,
      bottomInset: 0,
    };
  }
  const effectiveLayoutShrink = layoutShrunk ? rawLayoutShrink : 0;
  const keyboardHeight = effectiveLayoutShrink + visualOcclusion;
  const top = Math.min(safeTop, visualOcclusion);
  // Only the visual-vs-layout remainder goes into --keyboard-inset so #terminal
  // does not double-subtract when #app-shell already shrank.
  const bottomInset = Math.max(0, visualOcclusion - top);
  return {
    open: true,
    layoutShrunk,
    keyboardHeight,
    vvTop: top,
    vvHeight: clampedVvHeight,
    bottomInset,
  };
}

/**
 * Tracks mobile virtual keyboard occlusion across both visual-viewport shrink
 * and mobile layout-viewport shrink.
 */
export class KeyboardViewport {
  constructor(options) {
    this.shell = options.shell;
    this.terminalElement = options.terminalElement;
    this.viewportElement = options.viewportElement;
    this.chromeElement = options.chromeElement;
    this.inputElement = options.inputElement || null;
    this.root = options.root || document.documentElement;
    this.onOcclusionChange = options.onOcclusionChange || (() => {});
    this.isMobileViewport = options.isMobileViewport || defaultIsMobileViewport;
    this.mode = normalizeKeyboardViewportMode(options.mode);
    this.simulatedOcclusion = null;
    this.unoccludedLayout = null;
    this._layoutShrinkActive = false;
    this.open = false;
    this.metrics = {
      open: false,
      layoutShrunk: false,
      keyboardHeight: 0,
      vvTop: 0,
      vvHeight: 0,
      bottomInset: 0,
    };
    this._syncQueued = false;
    this._controller = new AbortController();
    this._shellObserver = null;
    this._installListeners();
    this.sync();
  }

  _installListeners() {
    const signal = this._controller.signal;
    const syncNow = () => this.sync();
    const schedule = () => this.scheduleSync();
    // Sync synchronously on resize so --viewport-stage-height locks before
    // ResizeObserver sees #screen change in the same frame.
    window.addEventListener("resize", syncNow, { signal });
    window.visualViewport?.addEventListener("resize", syncNow, { signal });
    window.visualViewport?.addEventListener("scroll", schedule, { signal });
    document.addEventListener(
      "fullscreenchange",
      () => {
        this.unoccludedLayout = null;
        this._layoutShrinkActive = false;
        syncNow();
      },
      { signal },
    );
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.hidden) {
          this._layoutShrinkActive = false;
        } else {
          this.scheduleSync();
        }
      },
      { signal },
    );
    if (typeof ResizeObserver === "function" && this.shell) {
      this._shellObserver = new ResizeObserver(schedule);
      this._shellObserver.observe(this.shell);
    }
  }

  setMode(mode) {
    const normalized = normalizeKeyboardViewportMode(mode);
    if (normalized === this.mode) return;
    this.mode = normalized;
    this.sync();
  }

  setSimulatedOcclusion(occlusion) {
    if (!occlusion || !(Number(occlusion.height) > 0)) {
      this.simulatedOcclusion = null;
    } else {
      this.simulatedOcclusion = {
        height: Number(occlusion.height),
        offsetTop: Math.max(0, Number(occlusion.offsetTop) || 0),
      };
    }
    this.sync();
    return this.state;
  }

  scheduleSync() {
    if (this._syncQueued) return;
    this._syncQueued = true;
    requestAnimationFrame(() => {
      this._syncQueued = false;
      if (!this._controller.signal.aborted) this.sync();
    });
  }

  get state() {
    return {
      mode: this.mode,
      open: this.open,
      keyboardHeight: this.metrics.keyboardHeight,
      vvTop: this.metrics.vvTop,
      vvHeight: this.metrics.vvHeight,
      bottomInset: this.metrics.bottomInset,
    };
  }

  _canDetectLayoutShrink(layoutWidth) {
    if (
      this.simulatedOcclusion ||
      !this.unoccludedLayout ||
      Math.abs(layoutWidth - this.unoccludedLayout.width) >= LAYOUT_MATCH_EPSILON_PX ||
      !this.isMobileViewport()
    ) {
      return false;
    }
    return this._layoutShrinkActive || isEditableElement(document.activeElement);
  }

  _measureRaw() {
    const shellRect = this.shell.getBoundingClientRect();
    const layoutWidth = shellRect.width;
    const layoutHeight = shellRect.height;
    if (this.simulatedOcclusion) {
      const vvHeight = Math.max(1, layoutHeight - this.simulatedOcclusion.height);
      const metrics = computeKeyboardMetrics({
        layoutHeight,
        vvHeight,
        vvOffsetTop: this.simulatedOcclusion.offsetTop,
        vvScale: 1,
      });
      return { layoutWidth, layoutHeight, metrics };
    }
    const vv = window.visualViewport;
    const baselineHeight = this._canDetectLayoutShrink(layoutWidth)
      ? this.unoccludedLayout.height
      : null;
    const metrics = computeKeyboardMetrics({
      layoutHeight,
      vvHeight: vv ? vv.height : layoutHeight,
      vvOffsetTop: vv ? vv.offsetTop : 0,
      vvScale: vv ? vv.scale : 1,
      baselineHeight,
      wasLayoutShrunk: this._layoutShrinkActive,
    });
    return { layoutWidth, layoutHeight, metrics };
  }

  _resolveFullViewportHeight(layoutWidth, layoutHeight) {
    if (
      this.unoccludedLayout &&
      Math.abs(layoutWidth - this.unoccludedLayout.width) < LAYOUT_MATCH_EPSILON_PX &&
      Math.abs(layoutHeight - this.unoccludedLayout.height) < LAYOUT_MATCH_EPSILON_PX
    ) {
      return this.unoccludedLayout.viewportHeight;
    }
    const topPadding = parseFloat(getComputedStyle(this.terminalElement).paddingTop) || 0;
    const closedChromeHeight =
      this.unoccludedLayout?.chromeHeight ?? this.chromeElement.getBoundingClientRect().height;
    const computed = Math.max(1, layoutHeight - topPadding - closedChromeHeight);
    this.unoccludedLayout = {
      width: layoutWidth,
      height: layoutHeight,
      viewportHeight: computed,
      chromeHeight: closedChromeHeight,
    };
    return computed;
  }

  _applyRootMetrics(metrics) {
    if (metrics.open) {
      this.root.style.setProperty("--vv-top", `${metrics.vvTop}px`);
      this.root.style.setProperty("--vv-height", `${metrics.vvHeight}px`);
      this.root.style.setProperty("--keyboard-inset", `${metrics.bottomInset}px`);
      this.terminalElement.style.setProperty("--keyboard-vv-top", `${metrics.vvTop}px`);
      this.terminalElement.style.setProperty("--keyboard-inset", `${metrics.bottomInset}px`);
      this.terminalElement.classList.add("keyboard-open");
    } else {
      this.root.style.removeProperty("--vv-top");
      this.root.style.removeProperty("--vv-height");
      this.root.style.removeProperty("--keyboard-inset");
      this.terminalElement.style.removeProperty("--keyboard-vv-top");
      this.terminalElement.style.removeProperty("--keyboard-inset");
      this.terminalElement.classList.remove("keyboard-open");
    }
  }

  sync() {
    const wasOpen = this.open;
    const { layoutWidth, layoutHeight, metrics } = this._measureRaw();
    if (!wasOpen && metrics.open && !metrics.layoutShrunk) {
      const viewportHeight = this.viewportElement.getBoundingClientRect().height;
      const chromeHeight = this.chromeElement.getBoundingClientRect().height;
      if (viewportHeight > 0 && layoutHeight > 0) {
        this.unoccludedLayout = {
          width: layoutWidth,
          height: layoutHeight,
          viewportHeight,
          chromeHeight,
        };
      }
    }
    this.metrics = metrics;
    this.open = metrics.open;
    this._layoutShrinkActive = metrics.open && metrics.layoutShrunk;

    if (!metrics.open) {
      // Restore full #terminal bounds before clearing stage height so <canvas>
      // stays at its exact full height without triggering ResizeObserver.
      this._applyRootMetrics(metrics);
      this.onOcclusionChange(null);
      const viewportHeight = this.viewportElement.getBoundingClientRect().height;
      const chromeHeight = this.chromeElement.getBoundingClientRect().height;
      if (viewportHeight > 0 && layoutHeight > 0) {
        this.unoccludedLayout = {
          width: layoutWidth,
          height: layoutHeight,
          viewportHeight,
          chromeHeight,
        };
      }
      return this.state;
    }

    // If iOS Safari shifted visualViewport while the terminal input is focused,
    // ask it to settle back to 0; vvTop compensation keeps layout aligned either way.
    if (
      !this.simulatedOcclusion &&
      metrics.vvTop > 0 &&
      this.inputElement &&
      document.activeElement === this.inputElement
    ) {
      window.scrollTo(0, 0);
    }

    if (this.mode === "resize") {
      this._applyRootMetrics(metrics);
      this.onOcclusionChange(null);
      return this.state;
    }

    // Pan mode: lock the terminal stage to the exact unoccluded height BEFORE
    // shrinking #terminal around the keyboard so ResizeObserver never fires.
    const unoccludedHeight =
      metrics.layoutShrunk && this.unoccludedLayout ? this.unoccludedLayout.height : layoutHeight;
    const fullHeight = this._resolveFullViewportHeight(layoutWidth, unoccludedHeight);
    const provisionalVisible = Math.max(1, fullHeight - metrics.keyboardHeight);
    this.onOcclusionChange({ visibleHeight: provisionalVisible, fullHeight });
    this._applyRootMetrics(metrics);
    const visibleHeight = Math.max(1, this.viewportElement.getBoundingClientRect().height);
    this.onOcclusionChange({ visibleHeight, fullHeight });
    return this.state;
  }

  dispose() {
    this._controller.abort();
    this._shellObserver?.disconnect();
    this._shellObserver = null;
    this._layoutShrinkActive = false;
    this._applyRootMetrics({
      open: false,
      layoutShrunk: false,
      vvTop: 0,
      vvHeight: 0,
      bottomInset: 0,
    });
    this.onOcclusionChange(null);
  }
}
