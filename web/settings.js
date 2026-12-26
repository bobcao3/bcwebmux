// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { renderFontFamily } from "/wgpu-terminal/src/TerminalOptions.js";
export { renderFontFamily };
import {
  fileServiceReady,
  normalizeFileServiceConfig,
  resolveFileServiceLink,
} from "./FileServiceLinks.js";
import { normalizeKeyboardViewportMode } from "./KeyboardViewport.js";
import { html, render } from "./lib/lit-html/lit-html.js";
import { repeat } from "./lib/lit-html/directives/repeat.js";

const STORAGE_KEY = "bcwebmux.settings.v1";
// The server publishes machine-local defaults there (the file service this machine runs);
// use only as a seed for browsers that have not configured their own.
const CLIENT_CONFIG_PATH = "/api/client-config";
const DEFAULT_PROFILE = "platinum-dark";
const COLOR_PROFILE_VERSION = 1;
const COLOR_FIELDS = [
  "background",
  "foreground",
  "surface",
  "border",
  "accent",
  "muted",
  "success",
  "danger",
];
const FONT_SIZE_MIN = 8;
const FONT_SIZE_MAX = 32;
const GLYPH_CACHE_MAX_MIB = 256;
export const FONT_OPTIONS = Object.freeze({
  "jetbrains-mono": {
    name: "JetBrains Mono Nerd Font",
    cssFamily: "JetBrains Mono Nerd Font",
    wasmId: 0,
  },
  "fira-code": { name: "Fira Code", cssFamily: "Fira Code", wasmId: 0, canvasOnly: true },
});
export const FONT_FALLBACK_VERSION = 2;
export const DEFAULT_FONT_FALLBACKS = Object.freeze({
  "jetbrains-mono": Object.freeze([
    "ui-monospace",
    "Noto Color Emoji",
    "SFMono-Regular",
    "Cascadia Mono",
    "Noto Sans Mono CJK SC",
    "Noto Sans CJK SC",
    "Microsoft YaHei UI",
    "PingFang SC",
    "Noto Sans Symbols 2",
    "monospace",
  ]),
  "fira-code": Object.freeze([
    "ui-monospace",
    "Noto Color Emoji",
    "SFMono-Regular",
    "Cascadia Mono",
    "Noto Sans Mono CJK SC",
    "Noto Sans CJK SC",
    "Microsoft YaHei UI",
    "PingFang SC",
    "JetBrains Mono Nerd Font",
    "Noto Sans Symbols 2",
    "monospace",
  ]),
});

export function normalizeFontFamilies(value, fallback = DEFAULT_FONT_FALLBACKS["jetbrains-mono"]) {
  const source = Array.isArray(value) ? value : fallback;
  const families = [];
  const seen = new Set();
  for (const entry of source) {
    if (typeof entry !== "string") continue;
    let family = entry.trim();
    if (
      family.length >= 2 &&
      ((family.startsWith('"') && family.endsWith('"')) ||
        (family.startsWith("'") && family.endsWith("'")))
    ) {
      family = family.slice(1, -1).trim();
    }
    if (!family || /[\u0000-\u001f\u007f-\u009f;{}]/.test(family)) continue;
    const key = family.toLowerCase();
    if (seen.has(key) || key === "monospace") continue;
    seen.add(key);
    families.push(family);
    if (families.length === 31) break;
  }
  families.push("monospace");
  return families;
}

function migrateFontFamilies(families, version = 0) {
  if (version >= FONT_FALLBACK_VERSION) return families;
  families = normalizeFontFamilies(
    families.map((family) => (family.toLowerCase() === "noto emoji" ? "Noto Color Emoji" : family)),
  );
  if (version >= 1 || families.some((family) => family.toLowerCase() === "noto color emoji"))
    return families;
  const uiMonospaceIndex = families.findIndex((family) => family.toLowerCase() === "ui-monospace");
  const symbolsIndex = families.findIndex(
    (family) => family.toLowerCase() === "noto sans symbols 2",
  );
  const insertionIndex =
    uiMonospaceIndex >= 0
      ? uiMonospaceIndex + 1
      : symbolsIndex >= 0
        ? symbolsIndex
        : families.length - 1;
  return [
    ...families.slice(0, insertionIndex),
    "Noto Color Emoji",
    ...families.slice(insertionIndex),
  ];
}

const DEFAULT_SETTINGS = Object.freeze({
  fontFamily: "jetbrains-mono",
  fontSize: 14,
  ligatures: true,
  osc52ClipboardWrite: true,
  grainStrength: 4,
  glyphCacheMaxMiB: GLYPH_CACHE_MAX_MIB,
  perfMode: "simple",
  renderer: "canvas",
  keyboardViewportMode: "pan",
});

export const BUILTIN_PROFILES = Object.freeze({
  "platinum-dark": {
    name: "Platinum Dark",
    description: "Warm charcoal with pastel lavender, rose, amber, and sage.",
    background: "#0c0c0e",
    foreground: "#f7f4e8",
    surface: "#25232c",
    border: "#736c82",
    accent: "#d2cbf0",
    muted: "#b5adba",
    success: "#add1ad",
    danger: "#f0c1d3",
    ansi: [
      "#312d38",
      "#dfa1af",
      "#a0c096",
      "#ffcf78",
      "#aca8d9",
      "#d4aacf",
      "#a2cfc7",
      "#e7e1cf",
      "#91899a",
      "#f0c1d3",
      "#bde1b3",
      "#ffdd9e",
      "#d2cbf0",
      "#e9bde1",
      "#bce3da",
      "#fffaf0",
    ],
  },
  "github-dark-high-contrast": {
    name: "GitHub Dark High Contrast",
    description: "Maximum contrast on GitHub's near-black canvas.",
    background: "#0a0c10",
    foreground: "#f0f3f6",
    surface: "#161b22",
    border: "#7a828e",
    accent: "#58a6ff",
    muted: "#9ea7b3",
    success: "#3fb950",
    danger: "#ff6a69",
    ansi: [
      "#0a0c10",
      "#ff6a69",
      "#56d364",
      "#e3b341",
      "#58a6ff",
      "#d2a8ff",
      "#39c5cf",
      "#b1bac4",
      "#7a828e",
      "#ff938a",
      "#6bc46d",
      "#f2cc60",
      "#79c0ff",
      "#d2a8ff",
      "#56d4dd",
      "#ffffff",
    ],
  },
  "github-dark-dimmed": {
    name: "GitHub Dark Dimmed",
    description: "A softer blue-gray dark profile.",
    background: "#22272e",
    foreground: "#adbac7",
    surface: "#2d333b",
    border: "#636e7b",
    accent: "#539bf5",
    muted: "#768390",
    success: "#57ab5a",
    danger: "#e5534b",
    ansi: [
      "#22272e",
      "#e5534b",
      "#57ab5a",
      "#c69026",
      "#539bf5",
      "#b083f0",
      "#39c5cf",
      "#adbac7",
      "#636e7b",
      "#f47067",
      "#6bc46d",
      "#daaa3f",
      "#6cb6ff",
      "#dcbdfb",
      "#56d4dd",
      "#cdd9e5",
    ],
  },
  "solarized-dark": {
    name: "Solarized Dark",
    description: "Low-glare cyan and blue with warm accents.",
    background: "#002b36",
    foreground: "#eee8d5",
    surface: "#073642",
    border: "#657b83",
    accent: "#2aa198",
    muted: "#839496",
    success: "#859900",
    danger: "#dc322f",
    ansi: [
      "#073642",
      "#dc322f",
      "#859900",
      "#b58900",
      "#268bd2",
      "#d33682",
      "#2aa198",
      "#eee8d5",
      "#002b36",
      "#cb4b16",
      "#586e75",
      "#657b83",
      "#839496",
      "#6c71c4",
      "#93a1a1",
      "#fdf6e3",
    ],
  },
  "amber-console": {
    name: "Amber Console",
    description: "A restrained monochrome phosphor profile.",
    background: "#120d05",
    foreground: "#ffd37a",
    surface: "#211708",
    border: "#9d6f22",
    accent: "#ffb52e",
    muted: "#b58a45",
    success: "#d5c05a",
    danger: "#ff7849",
    ansi: [
      "#120d05",
      "#c85d3e",
      "#a89b42",
      "#d39b32",
      "#bb8642",
      "#d17a45",
      "#c69b52",
      "#e7bd6b",
      "#765522",
      "#ff7849",
      "#d5c05a",
      "#ffb52e",
      "#d5a85c",
      "#ee9b5e",
      "#efc26c",
      "#ffe6ad",
    ],
  },
});

const DEFAULT_CUSTOM = {
  ...BUILTIN_PROFILES[DEFAULT_PROFILE],
  name: "Custom",
  description: "Your saved profile.",
};

function normalizeColor(value, fallback) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
    ? value.toLowerCase()
    : fallback;
}

function customAnsi(custom) {
  return DEFAULT_CUSTOM.ansi.map((color, index) =>
    index === 0 ? custom.background : index === 15 ? custom.foreground : color,
  );
}

function loadSettings() {
  const fallback = {
    ...DEFAULT_SETTINGS,
    fontFallbackVersion: FONT_FALLBACK_VERSION,
    fontFallbacks: Object.fromEntries(
      Object.keys(FONT_OPTIONS).map((id) => [
        id,
        normalizeFontFamilies(undefined, DEFAULT_FONT_FALLBACKS[id]),
      ]),
    ),
    selected: DEFAULT_PROFILE,
    custom: { ...DEFAULT_CUSTOM, ansi: [...DEFAULT_CUSTOM.ansi] },
    fileService: normalizeFileServiceConfig(),
    fileServiceTouched: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (!saved || typeof saved !== "object") return fallback;
    const custom = { ...DEFAULT_CUSTOM };
    for (const field of COLOR_FIELDS)
      custom[field] = normalizeColor(saved.custom?.[field], custom[field]);
    custom.ansi = customAnsi(custom);
    // Older settings saved the GitHub default even when the user never chose a theme.
    const savedProfile =
      !Object.hasOwn(saved, "colorProfileVersion") && saved.selected === "github-dark-high-contrast"
        ? DEFAULT_PROFILE
        : saved.selected;
    const selected =
      savedProfile === "custom" || BUILTIN_PROFILES[savedProfile] ? savedProfile : DEFAULT_PROFILE;
    const fontFamily = Object.hasOwn(FONT_OPTIONS, saved.fontFamily)
      ? saved.fontFamily
      : DEFAULT_SETTINGS.fontFamily;
    const fontSize = Number.isInteger(saved.fontSize)
      ? Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, saved.fontSize))
      : DEFAULT_SETTINGS.fontSize;
    const ligatures =
      typeof saved.ligatures === "boolean" ? saved.ligatures : DEFAULT_SETTINGS.ligatures;
    const osc52ClipboardWrite =
      typeof saved.osc52ClipboardWrite === "boolean"
        ? saved.osc52ClipboardWrite
        : DEFAULT_SETTINGS.osc52ClipboardWrite;
    const grainStrengthValue = Number(saved.grainStrength);
    const grainStrength = Number.isFinite(grainStrengthValue)
      ? Math.min(32, Math.max(0, Math.round(grainStrengthValue)))
      : DEFAULT_SETTINGS.grainStrength;
    const glyphCacheMaxMiB = Number.isInteger(saved.glyphCacheMaxMiB)
      ? Math.min(GLYPH_CACHE_MAX_MIB, Math.max(1, saved.glyphCacheMaxMiB))
      : DEFAULT_SETTINGS.glyphCacheMaxMiB;
    const perfMode = ["off", "simple", "detailed"].includes(saved.perfMode)
      ? saved.perfMode
      : DEFAULT_SETTINGS.perfMode;
    const renderer =
      FONT_OPTIONS[fontFamily].canvasOnly || saved.renderer === "kb-canvas"
        ? "canvas"
        : ["kb-stb", "canvas"].includes(saved.renderer)
          ? saved.renderer
          : DEFAULT_SETTINGS.renderer;
    const fontFallbacks = Object.fromEntries(
      Object.keys(FONT_OPTIONS).map((id) => {
        const fallbacks = normalizeFontFamilies(
          saved.fontFallbacks?.[id],
          DEFAULT_FONT_FALLBACKS[id],
        );
        return [id, migrateFontFamilies(fallbacks, saved.fontFallbackVersion)];
      }),
    );
    const fileService = normalizeFileServiceConfig(saved.fileService);
    const fileServiceTouched = Object.hasOwn(saved, "fileService");
    const keyboardViewportMode = normalizeKeyboardViewportMode(saved.keyboardViewportMode);
    return {
      fontFamily,
      fontSize,
      ligatures,
      osc52ClipboardWrite,
      grainStrength,
      glyphCacheMaxMiB,
      perfMode,
      renderer,
      keyboardViewportMode,
      fontFallbackVersion: FONT_FALLBACK_VERSION,
      fontFallbacks,
      selected,
      custom,
      fileService,
      fileServiceTouched,
    };
  } catch {
    return fallback;
  }
}

function saveSettings(settings) {
  try {
    const custom = Object.fromEntries(COLOR_FIELDS.map((field) => [field, settings.custom[field]]));
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        fontFamily: settings.fontFamily,
        fontSize: settings.fontSize,
        ligatures: settings.ligatures,
        osc52ClipboardWrite: settings.osc52ClipboardWrite,
        grainStrength: settings.grainStrength,
        glyphCacheMaxMiB: settings.glyphCacheMaxMiB,
        fontFallbackVersion: settings.fontFallbackVersion,
        fontFallbacks: Object.fromEntries(
          Object.entries(settings.fontFallbacks).map(([id, fallbacks]) => [id, [...fallbacks]]),
        ),
        perfMode: settings.perfMode,
        renderer: settings.renderer,
        keyboardViewportMode: settings.keyboardViewportMode,
        selected: settings.selected,
        colorProfileVersion: COLOR_PROFILE_VERSION,
        custom,
        ...(settings.fileServiceTouched && {
          fileService: {
            enabled: Boolean(settings.fileService.enabled),
            url: settings.fileService.url,
            localPrefix: settings.fileService.localPrefix,
            servedPrefix: settings.fileService.servedPrefix,
          },
        }),
      }),
    );
  } catch {
    // Storage can be unavailable in private or locked-down contexts; the active theme still works.
  }
}

function resolveProfile(settings) {
  return settings.selected === "custom" ? settings.custom : BUILTIN_PROFILES[settings.selected];
}

function resolveFont(settings) {
  return {
    ...FONT_OPTIONS[settings.fontFamily],
    canvasOnly: Boolean(FONT_OPTIONS[settings.fontFamily].canvasOnly),
    id: settings.fontFamily,
    size: settings.fontSize,
    ligatures: settings.ligatures,
    fallbacks: [...settings.fontFallbacks[settings.fontFamily]],
  };
}

function applyDocumentFont(font) {
  const families = normalizeFontFamilies([font.cssFamily, ...font.fallbacks]);
  document.documentElement.style.setProperty("--terminal-font", renderFontFamily(families));
  document.querySelector("#terminal").style.fontSize = `${font.size}px`;
}

function applyDocumentTheme(profile, id) {
  const root = document.documentElement;
  root.dataset.colorProfile = id;
  for (const field of COLOR_FIELDS) root.style.setProperty(`--color-${field}`, profile[field]);
  root.style.setProperty("--color-warning", profile.ansi[3]);
  root.style.colorScheme = profile.background === "#f6f8fa" ? "light" : "dark";
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", profile.background);
}

export function initializeSettings() {
  const dialog = document.querySelector("#settings-dialog");
  const openButton = document.querySelector("#settings-button");
  const closeButton = document.querySelector("#settings-close");
  const profileList = document.querySelector("#profile-list");
  const customForm = document.querySelector("#custom-profile-form");
  const customColorEditor = document.querySelector("#custom-color-editor");
  const fontSettingsForm = document.querySelector("#font-settings-form");
  const grainStrength = document.querySelector("#grain-strength");
  const grainStrengthValue = document.querySelector("#grain-strength-value");
  const fontSizeValue = document.querySelector("#font-size-value");
  const fontSizeDecrease = document.querySelector("#font-size-decrease");
  const fontSizeIncrease = document.querySelector("#font-size-increase");
  const fileServiceForm = document.querySelector("#file-service-form");
  const fileServicePreview = document.querySelector("#file-service-preview");
  const rendererStbOption =
    fontSettingsForm.elements.renderer.querySelector('option[value="kb-stb"]');
  const perfModeInputs = document.querySelectorAll('input[name="perfMode"]');
  const keyboardViewportModeInputs = document.querySelectorAll(
    'input[name="keyboardViewportMode"]',
  );
  const tablist = dialog.querySelector('[role="tablist"]');
  const settings = loadSettings();
  let onChange = () => {};
  let onFontChange = () => {};
  let onGrainChange = () => {};
  let onPerfChange = () => {};
  let onRendererChange = () => {};
  let onKeyboardViewportModeChange = () => {};
  let onOpen = () => {};
  let onClose = () => {};
  const syncRendererControl = () => {
    rendererStbOption.disabled = Boolean(FONT_OPTIONS[settings.fontFamily].canvasOnly);
  };
  const syncGrainStrength = () => {
    grainStrength.value = settings.grainStrength;
    grainStrengthValue.textContent = `${settings.grainStrength} / 255`;
  };
  const syncFontSize = () => {
    fontSizeValue.textContent = `${settings.fontSize}px`;
    fontSizeDecrease.disabled = settings.fontSize <= FONT_SIZE_MIN;
    fontSizeIncrease.disabled = settings.fontSize >= FONT_SIZE_MAX;
  };
  const applyFontSettings = () => {
    const font = resolveFont(settings);
    applyDocumentFont(font);
    saveSettings(settings);
    onFontChange(font);
  };
  const readFileServiceForm = () => ({
    enabled: fileServiceForm.elements.enabled.checked,
    url: fileServiceForm.elements.url.value,
    localPrefix: fileServiceForm.elements.localPrefix.value,
    servedPrefix: fileServiceForm.elements.servedPrefix.value,
  });
  // The preview resolves draft values with the switch forced on, so a half-typed
  // configuration is testable before it is enabled.
  const syncFileServicePreview = () => {
    const draft = normalizeFileServiceConfig({ ...readFileServiceForm(), enabled: true });
    const prefix = draft.localPrefix || "/home/you";
    const example = `file://${prefix === "/" ? "" : prefix}/example.txt`;
    const resolved = resolveFileServiceLink(example, draft, { pageHost: location.hostname });
    if (resolved && fileServiceForm.elements.enabled.checked) {
      fileServicePreview.dataset.tone = "ok";
    } else {
      delete fileServicePreview.dataset.tone;
    }
    fileServicePreview.textContent = resolved
      ? `${example} → ${resolved.url}`
      : fileServiceForm.elements.enabled.checked
        ? "Enter an http:// or https:// service URL and the local path prefix it serves."
        : "";
  };
  const syncFileServiceForm = () => {
    fileServiceForm.elements.enabled.checked = settings.fileService.enabled;
    fileServiceForm.elements.url.value = settings.fileService.url;
    fileServiceForm.elements.localPrefix.value = settings.fileService.localPrefix;
    fileServiceForm.elements.servedPrefix.value = settings.fileService.servedPrefix;
    syncFileServicePreview();
  };
  const adoptServerFileService = async () => {
    if (settings.fileServiceTouched) return;
    // The server publishes its machine-local file service as a seed for browsers without their own.
    try {
      const response = await fetch(CLIENT_CONFIG_PATH, { credentials: "same-origin" });
      if (!response.ok) return;
      const payload = await response.json();
      const config = normalizeFileServiceConfig({ ...payload?.fileService, enabled: true });
      if (settings.fileServiceTouched || !fileServiceReady(config)) return;
      settings.fileService = config;
      syncFileServiceForm();
    } catch {
      // Older servers may not provide this endpoint.
    }
  };

  const activate = (id, persist = true) => {
    settings.selected = id;
    const profile = resolveProfile(settings);
    applyDocumentTheme(profile, id);
    customColorEditor.hidden = id !== "custom";
    if (id === "custom") {
      for (const field of COLOR_FIELDS) customForm.elements[field].value = settings.custom[field];
    }
    profileList.querySelectorAll("input").forEach((input) => {
      input.checked = input.value === id;
    });
    if (persist) saveSettings(settings);
    onChange(profile);
  };

  // Profile options render as a keyed lit list; swatch backgrounds go
  // through CSSOM after render because style-src 'self' blocks style
  // attributes but exempts element.style sets.
  const swatchColors = (profile) => [
    profile.background,
    profile.foreground,
    profile.accent,
    profile.success,
    profile.danger,
  ];
  const renderProfileList = () => {
    const rows = [
      ...Object.entries(BUILTIN_PROFILES).map(([id, profile]) => ({
        id,
        name: profile.name,
        description: profile.description,
        colors: swatchColors(profile),
      })),
      {
        id: "custom",
        name: settings.custom.name,
        description: settings.custom.description,
        colors: swatchColors(settings.custom),
      },
    ];
    render(
      html`${repeat(
        rows,
        (row) => row.id,
        (row) =>
          html`<label class="profile-option"
            ><input
              type="radio"
              name="color-profile"
              value=${row.id}
              .checked=${settings.selected === row.id}
            /><span class="profile-copy"
              ><strong>${row.name}</strong><small>${row.description}</small></span
            ><span class="profile-swatches" aria-hidden="true"
              >${row.colors.map((color) => html`<i data-swatch=${color}></i>`)}</span
            ></label
          >`,
      )}`,
      profileList,
    );
    for (const swatch of profileList.querySelectorAll("i[data-swatch]"))
      swatch.style.background = swatch.dataset.swatch;
  };
  renderProfileList();

  const setTab = (id) => {
    dialog.querySelectorAll('[role="tab"]').forEach((tab) => {
      const active = tab.dataset.settingsTab === id;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    dialog.querySelectorAll('[role="tabpanel"]').forEach((panel) => {
      panel.hidden = panel.id !== `settings-panel-${id}`;
    });
  };

  openButton.addEventListener("click", () => {
    for (const field of COLOR_FIELDS) customForm.elements[field].value = settings.custom[field];
    syncGrainStrength();
    fontSettingsForm.elements.fontFamily.value = settings.fontFamily;
    fontSettingsForm.elements.fontFallbacks.value =
      settings.fontFallbacks[settings.fontFamily].join("\n");
    syncFontSize();
    fontSettingsForm.elements.ligatures.checked = settings.ligatures;
    if (fontSettingsForm.elements.osc52ClipboardWrite) {
      fontSettingsForm.elements.osc52ClipboardWrite.checked = settings.osc52ClipboardWrite;
    }
    syncRendererControl();
    fontSettingsForm.elements.renderer.value = settings.renderer;
    for (const input of perfModeInputs) input.checked = input.value === settings.perfMode;
    for (const input of keyboardViewportModeInputs)
      input.checked = input.value === settings.keyboardViewportMode;
    syncFileServiceForm();
    onOpen();
    dialog.showModal();
    let activeTab = dialog.querySelector('[role="tab"][aria-selected="true"]');
    if (!activeTab || activeTab.hidden) {
      setTab("color");
      activeTab = dialog.querySelector('[role="tab"][aria-selected="true"]');
    }
    activeTab?.focus();
  });
  closeButton.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    openButton.focus({ preventScroll: true });
    onClose();
  });
  profileList.addEventListener("change", (event) => {
    if (event.target.matches('input[name="color-profile"]')) activate(event.target.value);
  });
  tablist.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-settings-tab]");
    if (tab) setTab(tab.dataset.settingsTab);
  });
  tablist.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const tabs = [...tablist.querySelectorAll('[role="tab"]:not([hidden])')];
    if (!tabs.length) return;
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const next =
      tabs[(tabs.indexOf(document.activeElement) + direction + tabs.length) % tabs.length];
    setTab(next.dataset.settingsTab);
    next.focus();
  });
  customForm.addEventListener("submit", (event) => {
    event.preventDefault();
    for (const field of COLOR_FIELDS)
      settings.custom[field] = normalizeColor(
        customForm.elements[field].value,
        DEFAULT_CUSTOM[field],
      );
    settings.custom.ansi = customAnsi(settings.custom);
    renderProfileList();
    activate("custom");
  });
  fontSettingsForm.elements.fontFamily.value = settings.fontFamily;
  fontSettingsForm.elements.fontFallbacks.value =
    settings.fontFallbacks[settings.fontFamily].join("\n");
  syncFontSize();
  fontSettingsForm.elements.ligatures.checked = settings.ligatures;
  if (fontSettingsForm.elements.osc52ClipboardWrite) {
    fontSettingsForm.elements.osc52ClipboardWrite.checked = settings.osc52ClipboardWrite;
  }
  fontSettingsForm.elements.renderer.value = settings.renderer;
  syncRendererControl();
  syncGrainStrength();
  fontSizeDecrease.addEventListener("click", () => {
    settings.fontSize = Math.max(FONT_SIZE_MIN, settings.fontSize - 1);
    syncFontSize();
    applyFontSettings();
  });
  fontSizeIncrease.addEventListener("click", () => {
    settings.fontSize = Math.min(FONT_SIZE_MAX, settings.fontSize + 1);
    syncFontSize();
    applyFontSettings();
  });
  fileServiceForm.addEventListener("input", syncFileServicePreview);
  fileServiceForm.addEventListener("change", () => {
    settings.fileServiceTouched = true;
    settings.fileService = normalizeFileServiceConfig(readFileServiceForm());
    fileServiceForm.elements.url.value = settings.fileService.url;
    fileServiceForm.elements.localPrefix.value = settings.fileService.localPrefix;
    fileServiceForm.elements.servedPrefix.value = settings.fileService.servedPrefix;
    saveSettings(settings);
    syncFileServicePreview();
  });
  syncFileServiceForm();
  adoptServerFileService();
  fontSettingsForm.addEventListener("change", async (event) => {
    const previousFontFamily = settings.fontFamily;
    const requestedRenderer = ["kb-stb", "canvas"].includes(
      fontSettingsForm.elements.renderer.value,
    )
      ? fontSettingsForm.elements.renderer.value
      : DEFAULT_SETTINGS.renderer;
    const fontFamilyChanged = event.target === fontSettingsForm.elements.fontFamily;
    if (fontFamilyChanged) {
      settings.fontFamily = Object.hasOwn(FONT_OPTIONS, fontSettingsForm.elements.fontFamily.value)
        ? fontSettingsForm.elements.fontFamily.value
        : DEFAULT_SETTINGS.fontFamily;
      fontSettingsForm.elements.fontFallbacks.value =
        settings.fontFallbacks[settings.fontFamily].join("\n");
    }
    const renderer = FONT_OPTIONS[settings.fontFamily].canvasOnly ? "canvas" : requestedRenderer;
    syncRendererControl();
    fontSettingsForm.elements.renderer.value = renderer;
    if (renderer !== settings.renderer) {
      fontSettingsForm.elements.renderer.disabled = true;
      try {
        await onRendererChange(renderer);
        settings.renderer = renderer;
        saveSettings(settings);
      } catch {
        settings.fontFamily = previousFontFamily;
        fontSettingsForm.elements.fontFamily.value = previousFontFamily;
        fontSettingsForm.elements.fontFallbacks.value =
          settings.fontFallbacks[previousFontFamily].join("\n");
        fontSettingsForm.elements.renderer.value = settings.renderer;
        syncRendererControl();
        return;
      } finally {
        fontSettingsForm.elements.renderer.disabled = false;
      }
    }
    if (!fontFamilyChanged && event.target === fontSettingsForm.elements.renderer) return;
    if (event.target === fontSettingsForm.elements.osc52ClipboardWrite) {
      settings.osc52ClipboardWrite = fontSettingsForm.elements.osc52ClipboardWrite.checked;
      saveSettings(settings);
      return;
    }
    settings.ligatures = fontSettingsForm.elements.ligatures.checked;
    if (event.target === fontSettingsForm.elements.fontFallbacks) {
      const activeId = settings.fontFamily;
      settings.fontFallbacks[activeId] = normalizeFontFamilies(
        fontSettingsForm.elements.fontFallbacks.value.split(/\r?\n/),
        DEFAULT_FONT_FALLBACKS[activeId],
      );
      fontSettingsForm.elements.fontFallbacks.value = settings.fontFallbacks[activeId].join("\n");
    }
    applyFontSettings();
  });
  grainStrength.addEventListener("input", () => {
    const value = Number(grainStrength.value);
    settings.grainStrength = Number.isFinite(value)
      ? Math.min(32, Math.max(0, Math.round(value)))
      : DEFAULT_SETTINGS.grainStrength;
    syncGrainStrength();
    onGrainChange(settings.grainStrength);
  });
  grainStrength.addEventListener("change", () => saveSettings(settings));
  for (const input of perfModeInputs) {
    input.checked = input.value === settings.perfMode;
    input.addEventListener("change", () => {
      if (!input.checked) return;
      settings.perfMode = ["off", "simple", "detailed"].includes(input.value)
        ? input.value
        : DEFAULT_SETTINGS.perfMode;
      saveSettings(settings);
      onPerfChange(settings.perfMode);
    });
  }
  for (const input of keyboardViewportModeInputs) {
    input.checked = input.value === settings.keyboardViewportMode;
    input.addEventListener("change", () => {
      if (!input.checked) return;
      settings.keyboardViewportMode = normalizeKeyboardViewportMode(input.value);
      saveSettings(settings);
      onKeyboardViewportModeChange(settings.keyboardViewportMode);
    });
  }

  applyDocumentTheme(resolveProfile(settings), settings.selected);
  customColorEditor.hidden = settings.selected !== "custom";
  applyDocumentFont(resolveFont(settings));
  return {
    get profile() {
      return resolveProfile(settings);
    },
    get font() {
      return resolveFont(settings);
    },
    get grainStrength() {
      return settings.grainStrength;
    },
    get glyphCacheMaxMiB() {
      return settings.glyphCacheMaxMiB;
    },
    get perfMode() {
      return settings.perfMode;
    },
    get renderer() {
      return settings.renderer;
    },
    get keyboardViewportMode() {
      return settings.keyboardViewportMode;
    },
    get fileService() {
      return settings.fileService;
    },
    get osc52ClipboardWrite() {
      return settings.osc52ClipboardWrite;
    },
    setOnChange(callback) {
      onChange = callback || (() => {});
    },
    setOnFontChange(callback) {
      onFontChange = callback || (() => {});
    },
    setOnGrainChange(callback) {
      onGrainChange = callback || (() => {});
    },
    setOnPerfChange(callback) {
      onPerfChange = callback || (() => {});
    },
    setOnRendererChange(callback) {
      onRendererChange = callback || (() => {});
    },
    setOnKeyboardViewportModeChange(callback) {
      onKeyboardViewportModeChange = callback || (() => {});
    },
    setLifecycle(callbacks = {}) {
      onOpen = typeof callbacks.onOpen === "function" ? callbacks.onOpen : () => {};
      onClose = typeof callbacks.onClose === "function" ? callbacks.onClose : () => {};
    },
  };
}
