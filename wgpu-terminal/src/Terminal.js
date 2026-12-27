// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { FramePresenter } from "./browser/render/FramePresenter.js";
import { ProgressOverlay } from "./browser/render/ProgressOverlay.js";
import { TerminalCore } from "./TerminalCore.js";
import {
  createCore as createHostedCore,
  attachCore as attachHostedCore,
  restoreSnapshot as restoreHostedSnapshot,
} from "./TerminalCoreHost.js";
import { EventEmitter } from "./common/EventEmitter.js";
import {
  normalizeRenderBackend,
  acquireRenderBackend,
  releaseRenderBackend,
} from "./browser/render/RenderBackend.js";
import {
  ABSOLUTE_GLYPH_CACHE_MAX_BYTES,
  TERMINAL_CELL_PROTOCOL_LIMIT,
  normalizeByteLimit,
} from "./browser/render/GlyphAtlasLimits.js";
import { TerminalTextView } from "./browser/selection/TerminalTextView.js";
import { TerminalView } from "./browser/TerminalView.js";
import { FrameScheduler } from "./browser/FrameScheduler.js";
import { ViewportController } from "./browser/ViewportController.js";
import {
  FocusController,
  InputController,
  characterCode,
  eventCode,
  isModifierCode,
  modifierBits,
} from "./browser/input/InputController.js";
import { PointerController } from "./browser/input/PointerController.js";
import {
  COLOR_FIELDS,
  DEFAULT_FONT,
  DEFAULT_THEME,
  loadTerminalFonts,
  normalizeFont,
  validateRendererFont,
  normalizePowerPreference,
  renderFontFamily,
} from "./TerminalOptions.js";

function listenerError(error) {
  console.error("terminal event listener failed", error);
}

function createEmitter() {
  return new EventEmitter({ onListenerError: listenerError });
}

export class Terminal {
  constructor(options = {}) {
    if (!options || typeof options !== "object")
      throw new TypeError("terminal options must be an object");
    this.options = {
      wasmUrl: options.wasmUrl || "/terminal.wasm",
      wasmFontUrls: options.wasmFontUrls,
      renderer: options.renderer === "kb-stb" ? "kb-stb" : "canvas",
      renderBackend: normalizeRenderBackend(options.renderBackend),
      powerPreference: normalizePowerPreference(options.powerPreference),
      font: normalizeFont(options.font),
      theme: options.theme || DEFAULT_THEME,
      grainStrength: Number.isFinite(Number(options.grainStrength))
        ? Number(options.grainStrength)
        : 4,
      glyphCacheMaxBytes: normalizeByteLimit(
        options.glyphCacheMaxBytes,
        ABSOLUTE_GLYPH_CACHE_MAX_BYTES,
        "glyph cache byte limit",
      ),
      elements: options.elements,
      terminalElement: options.terminalElement,
      inputDebug: Boolean(options.inputDebug),
      debugElements: options.debugElements,
      clipboardWrite: options.clipboardWrite,
      canonicalGeometry: Boolean(options.canonicalGeometry),
    };
    validateRendererFont(this.options.renderer, this.options.font);
    this._rendererChangeGeneration = 0;
    this._opened = false;
    this._disposed = false;
    this._opening = null;
    this._cores = new Set();
    this._core = null;
    this._renderingCore = null;
    this._renderer = null;
    this._presenter = null;
    this._view = null;
    this._viewportController = null;
    this._progressOverlay = new ProgressOverlay();
    this._inputController = null;
    this._focusController = null;
    this._pointerController = null;
    this._textView = null;
    this._scheduler = null;
    this._coarsePointer = null;
    this._windowListenerController = null;
    this._fontChangeGeneration = 0;
    this._metricGeneration = 0;
    this._renderMetrics = null;
    this._recoveryGeneration = 0;
    this._recovering = null;
    this._pendingFont = null;
    this._activeTextRenderer = this.options.renderer;
    this._selectionMode = false;
    this._selectionFallbackFrame = null;
    this._restoreInputFocus = false;
    this._softModifiers = 0;
    this._pendingRxAt = 0;
    this._pendingInputAt = 0;
    this._state = {
      selectionMode: false,
      cols: 0,
      rows: 0,
      viewportMode: "active",
      scrollTotal: 0,
      scrollOffset: 0,
      scrollLength: 0,
      panActive: false,
      panOffsetPx: 0,
      panMaxPx: 0,
      rxLatencyMs: null,
      inputLatencyMs: null,
    };

    this._dataEmitter = createEmitter();
    this._resizeEmitter = createEmitter();
    this._selectionModeEmitter = createEmitter();
    this._softModifiersEmitter = createEmitter();
    this._titleEmitter = createEmitter();
    this._bellEmitter = createEmitter();
    this._notificationEmitter = createEmitter();
    this._linkEmitter = createEmitter();
    this._errorEmitter = createEmitter();
    this._rendererStateEmitter = createEmitter();
  }

  get element() {
    return this._view?.viewport;
  }
  get screenElement() {
    return this._view?.screen;
  }
  get textarea() {
    return this._view?.input;
  }
  get core() {
    return this._core;
  }
  get coreCount() {
    return this._cores.size;
  }
  get cols() {
    return this._state.cols;
  }
  get rows() {
    return this._state.rows;
  }
  get selectionMode() {
    return this._selectionMode;
  }
  get softModifiers() {
    return this._softModifiers;
  }
  get isComposing() {
    return Boolean(
      this._inputController?.isComposing || this._inputController?.isSendingComposition,
    );
  }
  get inputTrace() {
    return this._inputController?.trace || "";
  }
  get state() {
    const snapshot = this._renderer?.initialized ? this._renderer.stats : {};
    Object.assign(snapshot, this._core?.state || {}, this._state);
    return snapshot;
  }

  onData(listener) {
    return this._dataEmitter.event(listener);
  }
  onResize(listener) {
    return this._resizeEmitter.event(listener);
  }
  onSelectionModeChange(listener) {
    return this._selectionModeEmitter.event(listener);
  }
  onSoftModifiersChange(listener) {
    return this._softModifiersEmitter.event(listener);
  }
  onTitleChange(listener) {
    return this._titleEmitter.event(listener);
  }
  onBell(listener) {
    return this._bellEmitter.event(listener);
  }
  onNotification(listener) {
    return this._notificationEmitter.event(listener);
  }
  onLinkActivate(listener) {
    return this._linkEmitter.event(listener);
  }
  onError(listener) {
    return this._errorEmitter.event(listener);
  }
  onRendererStateChange(listener) {
    return this._rendererStateEmitter.event(listener);
  }
  _emitRendererState(status, error = null) {
    this._rendererStateEmitter.emit({ status, error });
  }

  async open(parent) {
    if (this._disposed) throw new Error("terminal is disposed");
    if (this._opened) throw new Error("terminal is already open");
    if (this._opening) return this._opening;
    this._opening = this._open(parent);
    try {
      await this._opening;
      this._opened = true;
      this._scheduler.schedule();
      return this;
    } catch (error) {
      this._errorEmitter.emit(error);
      this._disposeRuntime();
      throw error;
    } finally {
      this._opening = null;
    }
  }

  async _open(parent) {
    if (!(parent instanceof HTMLElement))
      throw new TypeError("terminal parent element is required");
    this._view = this.options.elements
      ? TerminalView.hydrate(this.options.elements)
      : TerminalView.create(parent);
    this._terminalElement = this.options.terminalElement || parent;
    this._coarsePointer = window.matchMedia("(hover: none) and (pointer: coarse)");
    this._reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    this._progressOverlay.reducedMotion = this._reducedMotion.matches;
    this._applyCssTheme(this.options.theme);
    this._applyCssFont(this.options.font);
    await Promise.all(loadTerminalFonts(this.options.font));
    await document.fonts.ready;

    this._scheduler = new FrameScheduler(this);
    this._viewportController = new ViewportController({
      terminalElement: this._terminalElement,
      viewport: this._view.viewport,
      scrollbar: this._view.scrollbar,
      scrollbarThumb: this._view.scrollbarThumb,
      screen: this._view.screen,
      isReady: () =>
        Boolean(
          this._core &&
          this._renderer &&
          !this._renderer.error &&
          this._renderer.available !== false &&
          !this._recovering,
        ),
      scrollBottom: () => this._core?.scrollBottom() === 1,
      scrollRow: (row) => this._core?.scrollRow(row) === 1,
      scrollDelta: (delta) => this._core?.scrollDelta(delta) === 1,
      inputRows: (rows, context) =>
        [null, "viewport", "mouse", "keys"][
          this._core?.scrollInput(
            rows,
            modifierBits(context?.modifiers ?? {}),
            context?.x ?? 0,
            context?.y ?? 0,
          )
        ],
      getInputController: () => this._inputController,
      resizeTerminal: (layout, pixels) => this._configureMetrics(layout, pixels),
      onResize: ({ cols, rows }) => {
        this._state.cols = cols;
        this._state.rows = rows;
        this._resizeEmitter.emit({ cols, rows });
      },
      onBeforeResize: () => {
        if (this._selectionMode) this.exitSelectionMode({ restoreFocus: false });
      },
      onPanChange: () => this._syncViewportPan(),
      scheduleFrame: (immediate) => this._scheduler.schedule(immediate),
    });
    const initialPixelViewport = this._viewportController.latestPixelViewport;
    const initialLayout = this._viewportController.physicalLayout(initialPixelViewport);
    this._renderMetrics = Object.freeze({
      ...initialLayout,
      generation: ++this._metricGeneration,
    });
    this._renderer = await acquireRenderBackend(
      this,
      this._view.screen,
      initialPixelViewport,
      this.options.renderer,
      this.options.renderBackend,
      this.options.glyphCacheMaxBytes,
      this.options.powerPreference,
    );
    this._bindBackendLifecycle(this._renderer);
    this._presenter = new FramePresenter(this, this._renderer);
    this._renderer.setPhysicalCellMetrics(
      initialLayout.cellWidth,
      initialLayout.cellHeight,
      initialLayout.fontSize,
      initialLayout.cols,
    );
    this._renderer.setGrainStrength(this.options.grainStrength);

    const core = new TerminalCore({
      wasmUrl: this.options.wasmUrl,
      wasmFontUrls: this.options.wasmFontUrls,
      renderer: this.options.renderer,
      font: this.options.font,
      theme: this.options.theme,
      clipboardWrite: this.options.clipboardWrite,
    });
    this._cores.add(core);
    this._registerTerminal(core, initialLayout);
    this._renderingCore = core;
    try {
      await this._renderer.initialize(initialLayout.cols * initialLayout.rows);
      await core.open({ cols: initialLayout.cols, rows: initialLayout.rows, host: this });
      this._core = core;
      this._presenter.selectTerminal(core);
    } catch (error) {
      this._releaseTerminal(core);
      this._cores.delete(core);
      throw error;
    } finally {
      this._renderingCore = null;
    }

    this._textView = new TerminalTextView(this._view.textView, {
      setSelection: (start, end) => {
        const handled = this._core.setSelectionRange(start, end);
        if (handled) this._scheduler.schedule(true);
        return handled;
      },
      clearSelection: () => {
        if (!this._core?.ready) return false;
        const handled = this._core.clearSelection();
        if (handled) this._scheduler.schedule(true);
        return handled;
      },
      selectionText: () => this.getSelection(),
    });

    this._inputController = new InputController({
      input: this._view.input,
      compositionView: this._view.composition,
      coarsePointer: this._coarsePointer,
      getRenderer: () => this._renderer,
      getState: () => this._state,
      getCellMetrics: () => ({
        width: this._renderMetrics.cellWidth / this._renderMetrics.scaleX,
        height: this._renderMetrics.cellHeight / this._renderMetrics.scaleY,
      }),
      getPanMetrics: () =>
        this._viewportController?.panState ?? {
          active: false,
          offsetPx: 0,
          visibleHeight: null,
        },
      sendCommittedInput: (text) => this._sendCommittedInput(text),
      sendKey: (event, action) => this._sendKey(event, action),
      sendSoftKey: (code, key) => this.sendKey(code, key),
      sendText: (text, paste) => this._input(text, paste),
      getSelectedText: () => this.getSelection(),
      clearActiveSelection: () => this.clearSelection(),
      inputDebug: this.options.inputDebug,
      debugElements: this.options.debugElements,
    });
    this._focusController = new FocusController({
      input: this._view.input,
      inputController: this._inputController,
      textView: this._textView,
      setFocused: (focused) => this._core?.focus(focused ? 1 : 0),
    });
    this._pointerController = new PointerController({
      viewport: this._view.viewport,
      surface: this._view.surface,
      screen: this._view.screen,
      getMetrics: () => this._renderMetrics,
      mouse: (action, button, modifiers, x, y, pressed) =>
        this._core?.mouse(
          ["press", "release", "move"].indexOf(action),
          { left: 1, right: 2, middle: 3, none: 255 }[button],
          modifierBits(modifiers),
          x,
          y,
          pressed ? 1 : 0,
        ) === 1,
      selection: (action, x, y) =>
        this._core?.selection(["start", "end", "extend", "cancel"].indexOf(action), x, y) === 1,
      hyperlinkAt: (x, y) => this._core?.hyperlinkAt(x, y),
      getSelectionMode: () => this._selectionMode,
      enterSelectionMode: (clientX, clientY, x, y) => {
        if (!this.enterSelectionMode()) return false;
        if (this._core.selectWord(x, y) === 1) this._scheduler.schedule(true);
        cancelAnimationFrame(this._selectionFallbackFrame);
        let attempts = 0;
        const selectFromMirror = () => {
          this._selectionFallbackFrame = null;
          if (!this._selectionMode || this._textView.hasSelection()) return;
          if (this._textView.selectWordAtPoint(clientX, clientY, { nearest: true })) return;
          attempts += 1;
          if (attempts < 4) this._selectionFallbackFrame = requestAnimationFrame(selectFromMirror);
        };
        this._selectionFallbackFrame = requestAnimationFrame(selectFromMirror);
        return true;
      },
      textView: this._textView,
      focusController: this._focusController,
      scheduleFrame: (immediate) => this._scheduler.schedule(immediate),
      scrollWheel: (event, context) => this._viewportController.scrollWheel(event, context),
      beginTouchScroll: (y) => this._viewportController.beginTouchScroll(y),
      updateTouchScroll: (y, context) => this._viewportController.updateTouchScroll(y, context),
      endTouchScroll: (y, context) => this._viewportController.endTouchScroll(y, context),
      cancelTouchScroll: () => this._viewportController.cancelTouchScroll(),
      cancelScrollGesture: () => this._viewportController.cancelScrollGesture(),
      onLink: (event) => this._linkEmitter.emit(event),
    });

    this._viewportController.resize(initialPixelViewport);
    this.setTheme(this.options.theme);
    await this.setFont(this.options.font);
    this._viewportController.start();
    this._installWindowListeners();
  }

  _registerTerminal(core, layout) {
    const visibleCells = layout.cols * layout.rows;
    if (
      !Number.isSafeInteger(visibleCells) ||
      visibleCells <= 0 ||
      visibleCells > TERMINAL_CELL_PROTOCOL_LIMIT
    ) {
      throw new RangeError("terminal viewport cell count is invalid");
    }
    const plan = this._presenter.registerTerminal(core, visibleCells, layout.cols);
    this._ensureFrameCapacity(visibleCells);
    this._installGlyphPartitions();
    return plan;
  }

  _prepareTerminalFrame(core, visibleCells) {
    if (
      !Number.isSafeInteger(visibleCells) ||
      visibleCells <= 0 ||
      visibleCells > TERMINAL_CELL_PROTOCOL_LIMIT
    ) {
      throw new RangeError("terminal viewport cell count is invalid");
    }
    this._presenter.resizeTerminalPartition(core, visibleCells);
    this._ensureFrameCapacity(visibleCells);
    this._installGlyphPartitions();
  }

  _ensureFrameCapacity(visibleCells) {
    if (!this._renderer.ensureFrameCapacity(visibleCells)) return false;
    this._presenter.invalidate();
    for (const core of this._cores) {
      if (core.ready) core.invalidateFrame();
    }
    return true;
  }

  _installGlyphPartition(core) {
    if (!core.ready) return 1;
    const partition = this._presenter?.glyphPartition(core);
    if (!partition) return 0;
    return core.setGlyphPartition(partition, this._renderer.atlasColumns);
  }

  _installGlyphPartitions() {
    for (const core of this._cores) {
      if (this._installGlyphPartition(core) !== 1) {
        const error = new Error("terminal glyph partition installation failed");
        this._renderer.error = error.message;
        throw error;
      }
    }
    return 1;
  }

  _releaseTerminal(core) {
    if (this._presenter?.glyphPartition(core)) {
      this._presenter.releaseTerminal(core);
      this._installGlyphPartitions();
    }
  }

  _isCoreActive(core) {
    return core === this._core || core === this._renderingCore;
  }

  _configureMetrics(layout, pixels) {
    const config = Object.freeze({ ...layout, generation: ++this._metricGeneration });
    this._renderer.setPhysicalCellMetrics(
      config.cellWidth,
      config.cellHeight,
      config.fontSize,
      config.cols,
      config.cols * config.rows,
    );
    this._renderer.resize(pixels.width, pixels.height);
    this._resizeActiveCore(config);
    this._renderMetrics = config;
    return true;
  }

  _bindBackendLifecycle(backend) {
    const suspend = (message) => {
      if (this._disposed || this._renderer !== backend) return false;
      backend.error ||= String(message || "renderer unavailable").slice(0, 256);
      this._progressOverlay.lastPresentedAt = null;
      this._scheduler?.suspend();
      this._presenter?.invalidate(false);
      return true;
    };
    backend.onFailure = (message) => {
      if (suspend(message)) this._emitRendererState("error", backend.error);
    };
    backend.onContextLost = (message) => {
      if (suspend(message)) this._emitRendererState("lost", backend.error);
    };
    backend.onDeviceLost = (message) => {
      if (suspend(message)) {
        this._emitRendererState("recovering", backend.error);
        this._recoverBackend(backend);
      }
    };
    backend.onContextRestored = () => {
      if (suspend()) {
        this._emitRendererState("recovering", "Restoring graphics context");
        this._recoverBackend(backend);
      }
    };
  }

  _recoverBackend(previous) {
    if (this._disposed || this._renderer !== previous) return Promise.resolve(false);
    if (this._recovering) return this._recovering;
    const generation = ++this._recoveryGeneration;
    const current = () => !this._disposed && generation === this._recoveryGeneration;
    const task = Promise.resolve().then(async () => {
      let backend;
      try {
        if (!current()) return false;
        releaseRenderBackend(this, previous);
        const pixels = this._viewportController.latestPixelViewport;
        backend = await acquireRenderBackend(
          this,
          this._view.screen,
          pixels,
          this._activeTextRenderer,
          previous.stats.backend,
          this.options.glyphCacheMaxBytes,
          this.options.powerPreference,
        );
        if (!current()) {
          releaseRenderBackend(this, backend);
          return false;
        }
        this._renderer = backend;
        this._bindBackendLifecycle(backend);
        this._presenter = new FramePresenter(this, backend);
        const metrics = this._renderMetrics;
        backend.setPhysicalCellMetrics(
          metrics.cellWidth,
          metrics.cellHeight,
          metrics.fontSize,
          metrics.cols,
        );
        backend.setGrainStrength(this.options.grainStrength);
        let capacity = metrics.cols * metrics.rows;
        for (const core of this._cores) {
          if (!core.ready) continue;
          const cells = Math.max(metrics.cols * metrics.rows, core.cols * core.rows);
          this._presenter.registerTerminal(core, cells, core.cols);
          capacity = Math.max(capacity, cells);
        }
        await backend.initialize(capacity);
        if (!current()) {
          releaseRenderBackend(this, backend);
          return false;
        }
        this._installGlyphPartitions();
        this._reloadRendererFont();
        this._presenter.selectTerminal(this._core);
        for (const core of this._cores)
          if (core.ready) {
            core.setRenderMetrics(metrics);
            core.invalidateFrame();
          }
        if (backend.error) throw new Error(backend.error);
        return true;
      } catch (error) {
        if (current()) {
          if (backend) releaseRenderBackend(this, backend);
          this._renderer.error = "renderer recovery failed";
          this._scheduler?.suspend();
          const err = new Error(
            `Renderer recovery failed: ${String(error?.message ?? error).slice(0, 256)}`,
          );
          err.kind = "renderer";
          this._errorEmitter.emit(err);
          this._emitRendererState("error", err.message);
        }
        return false;
      }
    });
    this._recovering = task;
    task.then((ok) => {
      if (this._recovering !== task) return;
      this._recovering = null;
      if (ok && current()) {
        try {
          this._viewportController.resize?.(this._viewportController.latestPixelViewport);
          this._scheduler?.recover();
          this._emitRendererState("healthy", null);
        } catch (error) {
          this._renderer.error = "renderer recovery layout failed";
          this._scheduler?.suspend();
          const err = new Error(String(error?.message ?? error).slice(0, 256));
          err.kind = "renderer";
          this._errorEmitter.emit(err);
          this._emitRendererState("error", err.message);
        }
      } else if (current()) this._scheduler?.suspend();
    });
    return task;
  }

  _resizeActiveCore(layout) {
    const core = this._renderingCore ?? this._core;
    if (core?.ready) {
      const visibleCells = this.options.canonicalGeometry
        ? Math.max(layout.cols * layout.rows, core.cols * core.rows)
        : layout.cols * layout.rows;
      this._prepareTerminalFrame(core, visibleCells);
      const result = this.options.canonicalGeometry
        ? core.setRenderMetrics(layout)
        : core.resize(layout);
      if (result !== 1) {
        const error = "terminal core resize failed";
        this._renderer.error = error;
        throw new Error(error);
      }
    }
    return 1;
  }

  _assertMutable() {
    for (const core of this._cores) core.assertMutable();
  }

  _consumeCoreFrame(core) {
    if (!this._isCoreActive(core)) return 0;
    return this._presenter.consumeFrame(core);
  }

  _coreTitleChanged(core, title) {
    if (core === this._core) this._titleEmitter.emit(title);
  }

  _coreBell(core) {
    if (core === this._core) this._bellEmitter.emit();
  }

  _coreNotification(core, notification) {
    if (core === this._core) this._notificationEmitter.emit(notification);
  }

  _coreRestored(core) {
    if (this._isCoreActive(core)) {
      this._viewportController.resize(this._viewportController.latestPixelViewport);
    }
  }

  _coreDisposed(core) {
    this._releaseTerminal(core);
    this._cores.delete(core);
    if (this._core === core) {
      this._viewportController?.cancelScrollGesture();
      this._core = null;
    }
    if (this._renderingCore === core) this._renderingCore = null;
  }

  _installWindowListeners() {
    this._windowListenerController?.abort();
    this._windowListenerController = new AbortController();
    const listen = (target, type, listener) => {
      target.addEventListener(type, listener, { signal: this._windowListenerController.signal });
    };
    listen(window, "focus", () => this._focusController.windowFocus());
    listen(this._reducedMotion, "change", () => {
      this._progressOverlay.reducedMotion = this._reducedMotion.matches;
      this._progressOverlay.lastPresentedAt = null;
      this._scheduler.requestPresentation();
    });
    listen(document.fonts, "loadingdone", () => {
      if (this._disposed || this.options.renderer !== "canvas" || this._pendingFont) return;
      for (const core of this._cores) if (core.ready) core.invalidateFrame();
      if (this._presenter) this._presenter.canvasRasterizer = null;
      this._presenter?.invalidate();
      this._viewportController.remeasureCells();
      this._viewportController.resize(this._viewportController.latestPixelViewport);
      this._scheduler.schedule();
    });
    listen(window, "blur", () => {
      this._inputController.clearShortcutState();
      this._focusController.windowBlur();
    });
    listen(document, "visibilitychange", () => {
      this._progressOverlay.lastPresentedAt = null;
      if (!document.hidden) {
        this._focusController.windowFocus();
        this._scheduler.resume();
      } else {
        this._scheduler.suspend();
      }
    });
    listen(this._coarsePointer, "change", () => {
      if (!this._coarsePointer.matches && this._selectionMode) {
        this.exitSelectionMode({ restoreFocus: false });
      }
      this._inputController.resetGeometry();
      if (this._inputController.isComposing) this._inputController.sync();
    });
  }

  _sampleMetric(name, value) {
    if (!Number.isFinite(value)) return;
    this._state[name] = this._state[name] == null ? value : this._state[name] * 0.8 + value * 0.2;
  }

  _renderFrame() {
    const core = this._renderingCore ?? this._core;
    if (!core) return;
    const startedAt = performance.now();
    const result = core.renderFrame();
    const elapsed = performance.now() - startedAt;
    if (Number.isFinite(elapsed)) {
      core._state.wasmFrameMs =
        core._state.wasmFrameMs == null ? elapsed : core._state.wasmFrameMs * 0.8 + elapsed * 0.2;
    }
    return result;
  }

  _submitFrameMetadata(metadata) {
    const submittedAt = performance.now();
    if (this._pendingRxAt) {
      this._sampleMetric("rxLatencyMs", submittedAt - this._pendingRxAt);
      this._pendingRxAt = 0;
    }
    if (this._pendingInputAt) {
      this._sampleMetric("inputLatencyMs", submittedAt - this._pendingInputAt);
      this._pendingInputAt = 0;
    }
    this._state.cols = metadata.cols;
    this._state.rows = metadata.rows;
    this._state.viewportMode = metadata.viewportMode;
    this._state.scrollTotal = metadata.scrollTotal;
    this._state.scrollOffset = metadata.scrollOffset;
    this._state.scrollLength = metadata.scrollLength;
    if (this._renderingCore) this._renderingCore.frameSubmitted();
    else this._core?.frameSubmitted();
  }

  _applyCssTheme(theme) {
    for (const field of COLOR_FIELDS) {
      if (theme?.[field]) this._terminalElement.style.setProperty(`--color-${field}`, theme[field]);
    }
  }

  _applyCssFont(font) {
    const family = `"${font.cssFamily.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}", ${renderFontFamily(font.fallbacks)}`;
    this._terminalElement.style.setProperty("--terminal-font", family);
    this._terminalElement.style.fontSize = `${font.size}px`;
  }

  setTheme(theme) {
    this._assertMutable();
    this.options.theme = theme;
    if (!this._terminalElement) return;
    this._applyCssTheme(theme);
    for (const core of this._cores) core.setTheme(theme);
    this._scheduler.schedule(true);
  }

  async setFont(fontOptions) {
    this._assertMutable();
    const previousFont = this.options.font;
    const font = normalizeFont({ ...this.options.font, ...(fontOptions || {}) });
    validateRendererFont(this.options.renderer, font);
    if (!this._terminalElement) {
      this.options.font = font;
      return font;
    }
    const generation = ++this._fontChangeGeneration;
    this._pendingFont = font;
    this._applyCssFont(font);
    try {
      await Promise.all(loadTerminalFonts(font));
      await document.fonts.ready;
      if (generation !== this._fontChangeGeneration || !this._core?.ready) return;
      if (this._recovering && !(await this._recovering)) {
        if (generation === this._fontChangeGeneration) {
          ++this._fontChangeGeneration;
          this._applyCssFont(previousFont);
          this._pendingFont = null;
        }
        throw new Error("renderer recovery failed during font change");
      }
      if (generation !== this._fontChangeGeneration || !this._core?.ready) return;
      for (const core of this._cores) core.setFont(font);
      this._viewportController.remeasureCells();
      this._viewportController.resize(this._viewportController.latestPixelViewport);
      this._reloadRendererFont();
      this.options.font = font;
      if (generation === this._fontChangeGeneration) this._pendingFont = null;
      this._scheduler.schedule(true);
    } catch (error) {
      if (generation === this._fontChangeGeneration) {
        this._applyCssFont(previousFont);
        this.options.font = previousFont;
        for (const core of this._cores) core.setFont(previousFont);
        this._viewportController.remeasureCells();
        this._viewportController.resize(this._viewportController.latestPixelViewport);
        this._reloadRendererFont();
        this._pendingFont = null;
        this._scheduler.schedule(true);
        if (error && (typeof error === "object" || typeof error === "function")) {
          error.kind ||= "font";
        }
        this._errorEmitter.emit(error);
      }
      throw error;
    }
  }

  async setRenderer(rendererName) {
    this._assertMutable();
    if (this._disposed) throw new Error("terminal is disposed");
    const normalized = rendererName === "kb-stb" ? "kb-stb" : "canvas";
    validateRendererFont(normalized, this.options.font);
    const generation = ++this._rendererChangeGeneration;
    if (!this._core?.ready || !this._renderer) {
      this.options.renderer = normalized;
      this._activeTextRenderer = normalized;
      return normalized;
    }
    if (this._recovering || this._renderer.error) throw new Error("renderer unavailable");
    const recoveryGeneration = this._recoveryGeneration;
    const cores = [...this._cores];
    await Promise.all(cores.map((core) => core._prepareRenderer(normalized)));
    this._assertMutable();
    if (this._disposed) throw new Error("terminal is disposed");
    if (generation !== this._rendererChangeGeneration) return this.options.renderer;
    if (
      this._recovering ||
      this._renderer.error ||
      recoveryGeneration !== this._recoveryGeneration
    ) {
      throw new Error("renderer changed during text renderer preparation");
    }
    validateRendererFont(normalized, this.options.font);
    if (this._pendingFont) validateRendererFont(normalized, this._pendingFont);
    if ([...this._cores].some((core) => !cores.includes(core))) {
      throw new Error("terminal cores changed during text renderer preparation");
    }
    for (const core of this._cores) validateRendererFont(normalized, core.options.font);
    this._renderer.setTextRenderer(normalized);
    this._installGlyphPartitions();
    for (const core of this._cores) core._applyRenderer(normalized);
    this.options.renderer = normalized;
    this._activeTextRenderer = normalized;
    this._scheduler.schedule(true);
    return normalized;
  }

  async createCore(options = {}) {
    return createHostedCore(this, options);
  }

  attachCore(core) {
    return attachHostedCore(this, core);
  }

  restoreSnapshot(data, core = this._core) {
    return restoreHostedSnapshot(this, data, core);
  }

  setGrainStrength(value) {
    const strength = Number(value);
    if (!Number.isFinite(strength) || strength < 0 || strength > 32) {
      throw new TypeError("invalid grain strength");
    }
    this.options.grainStrength = strength;
    if (!this._recovering && !this._renderer?.error) this._renderer?.setGrainStrength(strength);
  }

  setProgress(status) {
    this._assertMutable();
    if (this._progressOverlay.set(status)) this._scheduler?.requestPresentation();
  }

  setProgressBell(active) {
    this._assertMutable();
    if (this._progressOverlay.setBell(active, this.options.theme.ansi[3]))
      this._scheduler?.requestPresentation();
  }

  setViewportOcclusion(occlusion) {
    if (!this._viewportController) return null;
    return this._viewportController.setOcclusion(occlusion);
  }

  _syncViewportPan() {
    if (!this._viewportController) return;
    const pan = this._viewportController.panState;
    this._state.panActive = pan.active;
    this._state.panOffsetPx = pan.offsetPx;
    this._state.panMaxPx = pan.maxOffsetPx;
    const bottomChanged = this._progressOverlay.setBottomEdge(
      this._viewportController.visualBottomPx(),
    );
    if (bottomChanged && this._progressOverlay.visible) {
      this._scheduler?.requestPresentation();
    }
  }

  _reloadRendererFont() {
    if (!this._renderer) return;
    if (this._presenter) this._presenter.canvasRasterizer = null;
    this._renderer.reloadFont(getComputedStyle(this._terminalElement).fontFamily);
    this._installGlyphPartitions();
  }

  write(data) {
    if (!this._core) throw new Error("terminal is not open");
    if (!this._pendingRxAt) this._pendingRxAt = performance.now();
    this._core.write(data);
  }

  writeZstd(data, length, crc32c) {
    if (!this._core) throw new Error("terminal is not open");
    if (!this._pendingRxAt) this._pendingRxAt = performance.now();
    this._core.writeZstd(data, length, crc32c);
  }

  _input(text, paste) {
    const core = this._core;
    if (!core) throw new Error("terminal is not open");
    if (text) {
      this._viewportController.cancelMomentum();
      this._viewportController.reengagePanFollow();
      this.clearSelection();
    }
    core._input(text, paste);
  }

  input(text, options) {
    this._input(text, options?.paste === true);
  }

  paste(text) {
    this._input(text, true);
  }

  _sendKey(event, action) {
    const code = eventCode(event);
    let key = event.key || "";
    const mods = modifierBits(event) | this._softModifiers;
    if (this._softModifiers & 1 && /^[a-z]$/.test(key)) key = key.toUpperCase();
    const codepoint = key.codePointAt(0);
    const printable = codepoint !== undefined && key.length === (codepoint > 0xffff ? 2 : 1);
    if (this._inputController?.diagnostics.enabled) {
      this._inputController.diagnostics.log("key_encode", {
        originalCode: event.code,
        originalKey: event.key,
        originalKeyCode: event.keyCode,
        resolvedCode: code,
        action,
        modifiers: mods,
      });
    }
    const result = this._sendEncodedKey(code, key, action, mods, printable && mods & 1);
    if (action === 0 && !/^(Alt|Control|Meta|Shift)/.test(code)) this.clearSoftModifiers();
    return result;
  }

  _sendEncodedKey(code, key, action, mods, consumed) {
    if (action !== 0 && !isModifierCode(code)) {
      this._viewportController.cancelMomentum();
      this._viewportController.reengagePanFollow();
      this.clearSelection();
    }
    const codepoint = key.codePointAt(0);
    const printable = codepoint !== undefined && key.length === (codepoint > 0xffff ? 2 : 1);
    const text = printable ? key : "";
    return this._core.sendEncodedKey(code, text, action, mods, consumed);
  }

  setSoftModifiers(value) {
    const normalized = Number(value) & 7;
    if (normalized === this._softModifiers) return;
    this._softModifiers = normalized;
    this._softModifiersEmitter.emit(normalized);
  }

  clearSoftModifiers() {
    this.setSoftModifiers(0);
  }

  sendKey(code, key, modifiers = this._softModifiers) {
    if (!this._core?.ready) return 0;
    let effectiveKey = key;
    if (modifiers & 1 && /^[a-z]$/.test(effectiveKey)) effectiveKey = effectiveKey.toUpperCase();
    const codepoint = effectiveKey.codePointAt(0);
    const printable =
      codepoint !== undefined && effectiveKey.length === (codepoint > 0xffff ? 2 : 1);
    const down = this._sendEncodedKey(code, effectiveKey, 1, modifiers, printable && modifiers & 1);
    const up = this._sendEncodedKey(code, effectiveKey, 0, modifiers, printable && modifiers & 1);
    this.clearSoftModifiers();
    return down && up;
  }

  _sendCommittedInput(text) {
    for (const part of text.split(/(\r\n|\r|\n)/)) {
      if (part === "\r\n" || part === "\r" || part === "\n") this.sendKey("Enter", "Enter");
      else if (part) this._sendCommittedText(part);
    }
  }

  _sendCommittedText(text) {
    if (!this._softModifiers) {
      this.input(text);
      return;
    }
    if (!text) return;
    const codepoint = text.codePointAt(0);
    const firstLength = codepoint > 0xffff ? 2 : 1;
    let first = text.slice(0, firstLength);
    const mods = this._softModifiers;
    if (mods & 1 && /^[a-z]$/.test(first)) first = first.toUpperCase();
    const printable = first.length === (first.codePointAt(0) > 0xffff ? 2 : 1);
    this._sendEncodedKey(characterCode(first), first, 1, mods, printable && mods & 1);
    this._sendEncodedKey(characterCode(first), first, 0, mods, printable && mods & 1);
    this.clearSoftModifiers();
    if (text.length > firstLength) this.input(text.slice(firstLength));
  }

  getSelection() {
    return this._core?.getSelection() ?? null;
  }

  async copySelection() {
    const text = this.getSelection();
    if (text === null) return false;
    await navigator.clipboard.writeText(text);
    this.clearSelection();
    return true;
  }

  clearSelection() {
    const core = this._core;
    if (!core) return false;
    if (this._textView?.hasSelection()) {
      this._textView.clearBrowserSelection(true);
      return true;
    }
    const handled = core.clearSelection();
    if (handled) this._scheduler.schedule(true);
    return handled;
  }

  enterSelectionMode() {
    this._assertMutable();
    if (this._selectionMode || !this._core?.ready || !this._coarsePointer.matches) return false;
    this._restoreInputFocus = document.activeElement === this._view.input;
    this._pointerController.resetGestures();
    this.clearSoftModifiers();
    this._selectionMode = true;
    this._state.selectionMode = true;
    this._view.viewport.classList.add("selection-mode");
    this._focusController.suspend();
    this._textView.setEnabled(true);
    this._core.setTextViewEnabled(true);
    this._core.invalidateTextView();
    this._selectionModeEmitter.emit({ active: true, flush: true });
    this._scheduler.schedule(true);
    return true;
  }

  exitSelectionMode({ flush = true, restoreFocus = true } = {}) {
    this._assertMutable();
    if (!this._selectionMode) return false;
    cancelAnimationFrame(this._selectionFallbackFrame);
    this._selectionFallbackFrame = null;
    const shouldRestoreFocus = restoreFocus && this._restoreInputFocus;
    this._restoreInputFocus = false;
    this._textView.clearBrowserSelection(true);
    this._textView.setEnabled(false);
    this._core.setTextViewEnabled(false);
    this._selectionMode = false;
    this._state.selectionMode = false;
    this._view.viewport.classList.remove("selection-mode");
    this._selectionModeEmitter.emit({ active: false, flush, restoreFocus });
    this._focusController.resume();
    if (shouldRestoreFocus) this._focusController.restore();
    this._scheduler.schedule(true);
    return true;
  }

  focus() {
    this._focusController?.focus();
  }
  blur() {
    this._view?.input?.blur();
    if (this._core?.ready) this._core.focus(false);
  }
  commitComposition() {
    if (!this._inputController?.isComposing && !this._inputController?.isSendingComposition)
      return false;
    this._inputController.commit(true);
    return true;
  }
  suspendFocus() {
    this._focusController?.suspend();
  }
  resumeFocus({ focus = false } = {}) {
    this._focusController?.resume();
    if (focus) this._focusController?.focus();
  }

  resize() {
    this._assertMutable();
    return this._viewportController?.resize();
  }

  reset() {
    this._assertMutable();
    const core = this._core;
    if (!core) return false;
    if (this._selectionMode) this.exitSelectionMode({ flush: false, restoreFocus: false });
    this.clearPendingLatency();
    core.reset();
    this._renderer.error = null;
    this._emitRendererState("healthy", null);
    this._viewportController.resize();
    return true;
  }

  clearPendingLatency() {
    this._pendingRxAt = 0;
    this._pendingInputAt = 0;
    this._core?.clearPendingLatency();
  }

  readPixels() {
    if (!this._renderer) throw new Error("terminal is not open");
    return this._renderer.readPixels();
  }

  async readGlyphAtlas() {
    this._assertMutable();
    const renderer = this._renderer;
    if (
      this._disposed ||
      !renderer?.atlas?.texture ||
      renderer.error ||
      renderer.available === false ||
      this._recovering
    ) {
      throw new Error("Glyph texture is unavailable");
    }
    if (this._glyphAtlasReadPending) throw new Error("Glyph texture readback is already pending");
    const texture = renderer.atlas.texture;
    this._glyphAtlasReadPending = true;
    try {
      const snapshot = await renderer.readGlyphAtlas();
      if (
        this._disposed ||
        this._renderer !== renderer ||
        this._recovering ||
        renderer.error ||
        renderer.available === false ||
        renderer.atlas.texture !== texture
      ) {
        throw new Error("Glyph texture changed during readback; refresh to retry");
      }
      return snapshot;
    } finally {
      this._glyphAtlasReadPending = false;
    }
  }

  async readColorAtlas() {
    this._assertMutable();
    const renderer = this._renderer;
    if (
      this._disposed ||
      !renderer?.atlas?.colorTexture ||
      renderer.error ||
      renderer.available === false ||
      this._recovering
    ) {
      throw new Error("Glyph color texture is unavailable");
    }
    if (this._glyphAtlasReadPending) throw new Error("Glyph color readback is already pending");
    const texture = renderer.atlas.colorTexture;
    this._glyphAtlasReadPending = true;
    try {
      const snapshot = await renderer.readColorAtlas();
      if (
        this._disposed ||
        this._renderer !== renderer ||
        this._recovering ||
        renderer.error ||
        renderer.available === false ||
        renderer.atlas.colorTexture !== texture
      ) {
        throw new Error("Glyph color texture changed during readback; refresh to retry");
      }
      return snapshot;
    } finally {
      this._glyphAtlasReadPending = false;
    }
  }

  dispose() {
    this._assertMutable();
    if (this._disposed) return;
    this._disposed = true;
    this._disposeRuntime();
    for (const emitter of [
      this._dataEmitter,
      this._resizeEmitter,
      this._selectionModeEmitter,
      this._softModifiersEmitter,
      this._titleEmitter,
      this._bellEmitter,
      this._notificationEmitter,
      this._linkEmitter,
      this._errorEmitter,
      this._rendererStateEmitter,
    ])
      emitter.dispose();
  }

  _disposeRuntime() {
    this._assertMutable();
    ++this._recoveryGeneration;
    this._windowListenerController?.abort();
    this._windowListenerController = null;
    cancelAnimationFrame(this._selectionFallbackFrame);
    this._selectionFallbackFrame = null;
    this._pointerController?.dispose();
    this._inputController?.dispose();
    this._viewportController?.dispose();
    this._scheduler?.dispose();
    this._textView?.setEnabled(false);
    const cores = [...this._cores];
    for (const core of cores) core.dispose();
    this._cores.clear();
    this._core = null;
    this._renderingCore = null;
    releaseRenderBackend(this, this._renderer);
    this._view?.dispose();
    this._renderer = null;
    this._presenter = null;
    this._view = null;
    this._opened = false;
  }
}

export { DEFAULT_FONT, DEFAULT_THEME };
