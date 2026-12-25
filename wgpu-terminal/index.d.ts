export interface IDisposable {
  dispose(): void;
}

export interface GpuAdapterInfoDraft {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
}

export interface GpuTerminalStatsDraft {
  backend: "webgpu" | "webgl2";
  textRenderer: "kb-stb" | "canvas";
  shaderF16: boolean;
  fontFamily: string;
  fontReloads: number;
  gpuFrames: number;
  drawCalls?: number;
  coreSwitches: number;
  frameMs: number | null;
  queueDrainMs: number | null;
  gpuFrameMs: number | null;
  presentationOpportunityMs: number | null;
  bundleExecutions: number;
  rasterPasses: number;
  cacheHits: number;
  cacheMisses: number;
  grainStrength: number;
  atlasCapacity: number;
  colorAtlasCapacity: number;
  colorAtlasSlotsUsed: number;
  atlasLogicalCapacity: number;
  atlasRequiredSlots: number;
  glyphSlotsUsed: number;
  viewportWidth: number;
  viewportHeight: number;
  physicalCellWidth: number;
  physicalCellHeight: number;
  physicalFontSize: number;
  pixelScaleX: number;
  pixelScaleY: number;
  gpuAdapter: GpuAdapterInfoDraft;
  gpuFallbackAdapter: boolean;
  gpuError: string | null;
}

export interface TerminalViewElements {
  viewport: HTMLElement;
  surface: HTMLDivElement;
  scrollbar: HTMLDivElement;
  scrollbarThumb: HTMLDivElement;
  textView: HTMLDivElement;
  input: HTMLTextAreaElement;
  screen: HTMLCanvasElement;
  composition: HTMLDivElement;
}

export type TerminalRenderer = "kb-stb" | "canvas";

export type TerminalRenderBackend = "auto" | "webgpu" | "webgl2";

export interface TerminalProgress {
  state: "idle" | "working" | "done" | "blocked" | "error";
  progress?: number | null;
  paused?: boolean;
}

export interface TerminalTheme {
  background: string;
  foreground: string;
  surface?: string;
  border?: string;
  accent?: string;
  muted?: string;
  success?: string;
  danger?: string;
  ansi: readonly string[];
}

export interface TerminalFont {
  id?: string;
  name?: string;
  cssFamily: string;
  wasmId?: number;
  size: number;
  ligatures: boolean;
  fallbacks: readonly string[];
  /** Browser-only font: valid for canvas, rejected by kb-stb. */
  canvasOnly?: boolean;
}

export interface TerminalDebugElements {
  panel?: HTMLElement | null;
  log?: HTMLElement | null;
  clear?: HTMLElement | null;
  copy?: HTMLElement | null;
}

export interface TerminalOptions {
  wasmUrl?: string | URL;
  /** kb-stb fonts in regular, bold, italic, bold-italic order; fetched only when needed. Relative URLs resolve beside wasmUrl. */
  wasmFontUrls?: readonly [string | URL, string | URL, string | URL, string | URL];
  renderer?: TerminalRenderer;
  renderBackend?: TerminalRenderBackend;
  /** Optional GPU power hint; omitted uses browser default policy. */
  powerPreference?: "low-power" | "high-performance";
  canonicalGeometry?: boolean;
  font?: Partial<TerminalFont>;
  theme?: TerminalTheme;
  grainStrength?: number;
  glyphCacheMaxBytes?: number;
  elements?: TerminalViewElements;
  terminalElement?: HTMLElement;
  inputDebug?: boolean;
  debugElements?: TerminalDebugElements;
  clipboardWrite?: (text: string) => void | Promise<void>;
}

export interface TerminalCoreOptions {
  wasmUrl?: string | URL;
  /** kb-stb fonts in regular, bold, italic, bold-italic order; fetched only when needed. Relative URLs resolve beside wasmUrl. */
  wasmFontUrls?: readonly [string | URL, string | URL, string | URL, string | URL];
  renderer?: TerminalRenderer;
  font?: Partial<TerminalFont>;
  theme?: TerminalTheme;
  clipboardWrite?: (text: string) => void | Promise<void>;
}

export interface TerminalSelectionModeEvent {
  active: boolean;
  flush: boolean;
  restoreFocus?: boolean;
}

export interface TerminalViewportOcclusion {
  visibleHeight: number | null;
  fullHeight: number | null;
}

export interface TerminalPanState {
  active: boolean;
  offsetPx: number;
  maxOffsetPx: number;
  visibleHeight: number | null;
  fullHeight: number | null;
  clippedTop: boolean;
  clippedBottom: boolean;
}

export interface TerminalState extends Partial<GpuTerminalStatsDraft> {
  selectionMode: boolean;
  frames: number;
  rxBytes: number;
  txBytes: number;
  cols: number;
  rows: number;
  viewportMode: "active" | "top" | "pinned";
  scrollTotal: number;
  scrollOffset: number;
  scrollLength: number;
  panActive: boolean;
  panOffsetPx: number;
  panMaxPx: number;
  wasmParseMs: number | null;
  wasmFrameMs: number | null;
  rxLatencyMs: number | null;
  inputLatencyMs: number | null;
}

export interface TerminalCoreState {
  frames: number;
  rxBytes: number;
  txBytes: number;
  replyBytes: number;
  cols: number;
  rows: number;
  wasmParseMs: number | null;
  wasmFrameMs: number | null;
}

export interface GlyphPartition {
  baseSlot: number;
  slotCapacity: number;
  generation: number;
}

export interface FrameExpectations {
  cellSize: number;
  styleSize: number;
  frameSize: number;
  packetSize: number;
  maxCells: number;
  maxStyles: number;
  atlas: { columns: number; tileWidth: number; tileHeight: number };
}

/** Views are borrowed only for the synchronous consumeFrame callback. Do not retain them. */
export interface FramePacket {
  readonly token: number;
  readonly coreGeneration: number;
  readonly configGeneration: number;
  readonly leaseGeneration: number;
  readonly fullFrame: boolean;
  readonly revision: number;
  readonly graphicsRevision: number;
  readonly graphicsDraws: DataView;
  readonly graphicsResources: DataView;
  readonly cells: Uint8Array;
  readonly dirtyRanges: DataView;
  readonly dirtyRangesCount: number;
  readonly styles: Uint32Array;
  readonly styleBytes: Uint8Array;
  readonly stylesFirst: number;
  readonly stylesCount: number;
  readonly selections: Uint32Array;
  readonly selectionBytes: Uint8Array;
  readonly bitmapUploads: DataView;
  readonly bitmapUploadsCount: number;
  readonly bitmapUploadPixels: Uint8Array;
  readonly canvasRequests: DataView;
  readonly canvasRequestsCount: number;
  readonly canvasText: Uint8Array;
  readonly canvasTextLen: number;
  readonly textRows: DataView;
  readonly textCells: DataView;
  readonly textBytes: Uint8Array;
  readonly textChanged: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly frameCells: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly background: number;
  readonly foreground: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly cursorFlags: number;
  readonly cursorStyle: number;
  readonly scrollTotal: number;
  readonly scrollOffset: number;
  readonly scrollLength: number;
  readonly viewportMode: "active" | "top" | "pinned";
  readonly glyphPartitionBase: number;
  readonly glyphPartitionCapacity: number;
  readonly glyphPartitionGeneration: number;
  readonly glyphSlotsUsed: number;
}

export declare class TerminalCore implements IDisposable {
  constructor(options?: TerminalCoreOptions);
  readonly options: TerminalCoreOptions;
  readonly disposed: boolean;
  readonly ready: boolean;
  readonly cols: number;
  readonly rows: number;
  readonly state: TerminalCoreState;

  onData(listener: (data: Uint8Array) => void): IDisposable;
  onReply(listener: (data: Uint8Array) => void): IDisposable;
  onTitleChange(listener: (title: string) => void): IDisposable;
  onBell(listener: () => void): IDisposable;
  onNotification(listener: (notification: { title: string; body: string }) => void): IDisposable;
  onError(listener: (error: unknown) => void): IDisposable;

  open(size?: { cols?: number; rows?: number }): Promise<this>;
  write(data: string | ArrayBuffer | ArrayBufferView): void;
  /** Starts a new zstd stream; its next chunk carries the frame header. */
  resetZstdStream(): void;
  /**
   * Decodes and parses the next zstd stream chunk, which must end on a flush
   * boundary and expand to exactly `length` bytes with CRC-32C `crc32c`.
   */
  writeZstd(data: ArrayBuffer | ArrayBufferView, length: number, crc32c: number): void;
  /** Decodes complete zstd frames into `target`, sized to their exact output. */
  decodeZstdFrame(
    data: ArrayBuffer | ArrayBufferView,
    target: Uint8Array,
    crc32c: number,
  ): Uint8Array;
  input(text: string, options?: { paste?: boolean }): void;
  paste(text: string): void;
  setTheme(theme: TerminalTheme): void;
  setFont(font: Partial<TerminalFont>): void;
  setRenderer(renderer: TerminalRenderer): Promise<TerminalRenderer>;
  setRenderMetrics(layout: { cellWidth: number; cellHeight: number; fontSize: number }): number;
  setGlyphPartition(partition: GlyphPartition, atlasColumns: number): number;
  consumeFrame(
    consumer: (packet: FramePacket) => void | boolean,
    expectations: FrameExpectations,
  ): 0 | 1;
  invalidateFrame(): void;
  invalidateTextView(): void;
  setTextViewEnabled(enabled: boolean): number;
  scrollBottom(): number;
  scrollRow(row: number): number;
  scrollDelta(rows: number): number;
  scrollInput(rows: number, mods: number, x: number, y: number): number;
  mouse(
    action: number,
    button: number,
    mods: number,
    x: number,
    y: number,
    pressed: number,
  ): number;
  selection(action: number, x: number, y: number): number;
  selectWord(x: number, y: number): number;
  focus(focused: boolean): number;
  hyperlinkAt(x: number, y: number): string | null;
  resizeCanonical(options: {
    cols: number;
    rows: number;
    cellWidthPx?: number;
    cellHeightPx?: number;
  }): number;
  setReplayMode(enabled: boolean): number;
  getSelection(): string | null;
  clearSelection(): boolean;
  reset(): boolean;
  restoreSnapshot(data: string | ArrayBuffer | ArrayBufferView): void;
  clearPendingLatency(): void;
  dispose(): void;
}

export declare class Terminal implements IDisposable {
  constructor(options?: TerminalOptions);
  readonly options: TerminalOptions;
  readonly core: TerminalCore | undefined;
  readonly coreCount: number;
  readonly element: HTMLElement | undefined;
  readonly screenElement: HTMLCanvasElement | undefined;
  readonly textarea: HTMLTextAreaElement | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly selectionMode: boolean;
  readonly softModifiers: number;
  readonly isComposing: boolean;
  readonly inputTrace: string;
  readonly state: TerminalState;

  onData(listener: (data: Uint8Array) => void): IDisposable;
  onResize(listener: (size: { cols: number; rows: number }) => void): IDisposable;
  onSelectionModeChange(listener: (event: TerminalSelectionModeEvent) => void): IDisposable;
  onSoftModifiersChange(listener: (modifiers: number) => void): IDisposable;
  onTitleChange(listener: (title: string) => void): IDisposable;
  onBell(listener: () => void): IDisposable;
  onNotification(listener: (notification: { title: string; body: string }) => void): IDisposable;
  onLinkActivate(
    listener: (link: { uri: string; event: PointerEvent | MouseEvent }) => void,
  ): IDisposable;
  onError(listener: (error: unknown) => void): IDisposable;

  open(parent: HTMLElement): Promise<this>;
  createCore(options?: TerminalCoreOptions): Promise<TerminalCore>;
  attachCore(core: TerminalCore): TerminalCore;
  write(data: string | ArrayBuffer | ArrayBufferView): void;
  writeZstd(data: ArrayBuffer | ArrayBufferView, length: number, crc32c: number): void;
  input(text: string, options?: { paste?: boolean }): void;
  paste(text: string): void;
  setTheme(theme: TerminalTheme): void;
  setFont(font: Partial<TerminalFont>): Promise<void>;
  setRenderer(renderer: TerminalRenderer): Promise<TerminalRenderer>;
  setGrainStrength(value: number): void;
  /** Passing null hides the canvas overlay. The renderer accepts integer percentages from 0 to 100. */
  setProgress(status: TerminalProgress | null): void;
  setProgressBell(active: boolean): void;
  setViewportOcclusion(occlusion: TerminalViewportOcclusion | null): TerminalPanState | null;
  setSoftModifiers(value: number): void;
  clearSoftModifiers(): void;
  sendKey(code: string, key: string, modifiers?: number): number;
  commitComposition(): boolean;
  getSelection(): string | null;
  copySelection(): Promise<boolean>;
  clearSelection(): boolean;
  enterSelectionMode(): boolean;
  exitSelectionMode(options?: { flush?: boolean; restoreFocus?: boolean }): boolean;
  focus(): void;
  blur(): void;
  suspendFocus(): void;
  resumeFocus(options?: { focus?: boolean }): void;
  resize(): unknown;
  reset(): boolean;
  restoreSnapshot(data: string | ArrayBuffer | ArrayBufferView, core?: TerminalCore): void;
  readPixels(): Promise<{ width: number; height: number; format: string; data: Uint8Array }>;
  /** On-demand shared atlas snapshot (top-first R8), with pages stacked vertically and a 16 Mi-pixel limit. */
  readGlyphAtlas(): Promise<{
    width: number;
    height: number;
    columns: number;
    rows: number;
    tileWidth: number;
    tileHeight: number;
    format: "r8unorm";
    data: Uint8Array;
  }>;
  /** On-demand compact color overlay snapshot (top-first RGBA), with independent capacity and slot indices; pages stack vertically. */
  readColorAtlas(): Promise<{
    width: number;
    height: number;
    columns: number;
    rows: number;
    tileWidth: number;
    tileHeight: number;
    format: "rgba8unorm";
    data: Uint8Array;
  }>;
  clearPendingLatency(): void;
  dispose(): void;
}
