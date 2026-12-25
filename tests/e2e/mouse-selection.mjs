// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import sharp from "sharp";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Cdp, freePort, terminateProcess, waitFor as poll, delay } from "../support/index.mjs";
import { startDaemon } from "../support/daemon.mjs";
import { resolveServerPath, resolveWebRoot } from "../support/paths.mjs";
const waitFor = (check, timeout, message) => poll(check, timeout, message, 25);

const serverPath = resolveServerPath(process.argv[2]);
const webRoot = resolveWebRoot(process.argv[3]);
const serverPort = await freePort();
const debugPort = await freePort();
const profile = await mkdtemp(path.join(os.tmpdir(), "bcwebmux-mouse-selection-"));
let server;
let daemon;
let serverLog = "";
let chromium;
let pageCdp;
let browserCdp;

try {
  const session = await startDaemon(serverPath, profile);
  daemon = session.child;
  server = spawn(
    serverPath,
    [
      "--config",
      "/dev/null",
      "--auth=false",
      "--session-socket",
      session.socket,
      "--web-root",
      webRoot,
      "--listen",
      `127.0.0.1:${serverPort}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, XDG_STATE_HOME: profile } },
  );
  server.stdout.on("data", (data) => {
    serverLog += data;
  });
  server.stderr.on("data", (data) => {
    serverLog += data;
  });
  await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${serverPort}/`).catch(() => null);
      return response?.ok;
    },
    10000,
    () => `server failed to start\n${serverLog}`,
  );

  chromium = spawn(
    process.env.CHROMIUM || "chromium",
    [
      "--headless=new",
      "--force-device-scale-factor=1.25",
      "--window-size=1024,720",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--enable-unsafe-webgpu",
      "--use-angle=vulkan",
      "--ignore-gpu-blocklist",
      "--enable-features=Vulkan",
      "--disable-background-networking",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${serverPort}/?gpu-test=1`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let chromiumLog = "";
  chromium.stderr.on("data", (data) => {
    chromiumLog += data;
  });

  const target = await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
      if (!response?.ok) return null;
      const targets = await response.json();
      return targets.find(
        (item) =>
          item.type === "page" && item.url.startsWith(`http://127.0.0.1:${serverPort}/?gpu-test=1`),
      );
    },
    15000,
    () => `Chromium failed to expose the page\n${chromiumLog}`,
  );

  const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
  browserCdp = await Cdp.connect(version.webSocketDebuggerUrl);
  pageCdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await pageCdp.call("Runtime.enable");
  await pageCdp.call("Page.enable");
  await waitFor(
    async () => {
      const result = await evaluate("document.readyState").catch(() => null);
      return result === "complete";
    },
    10000,
    () => "page failed to become ready",
  );
  await waitFor(
    async () => evaluate("Boolean(window.bcwebmux?.connected)").catch(() => false),
    10000,
    () => {
      const exceptions = pageCdp.events.filter(
        (event) => event.method === "Runtime.exceptionThrown",
      );
      return `terminal did not connect\n${JSON.stringify(exceptions)}\n${chromiumLog}`;
    },
  );
  if ((await evaluate("Notification.permission")) === "default") {
    assert.equal(
      await evaluate("document.querySelector('#notification-dialog')?.open"),
      true,
      "notification dialog was not open by default",
    );
    await evaluate("document.querySelector('#notification-dialog-later').click()");
    await evaluate("new Promise(resolve => requestAnimationFrame(resolve))");
    assert.equal(
      await evaluate("document.querySelector('#notification-dialog')?.open"),
      false,
      "notification dialog did not close",
    );
  }

  const origin = `http://127.0.0.1:${serverPort}`;
  for (const name of ["clipboard-read", "clipboard-write"]) {
    await browserCdp.call("Browser.setPermission", {
      permission: { name },
      setting: "granted",
      origin,
    });
  }

  await evaluate("navigator.clipboard.writeText('sentinel')");
  const osc52Text = "OSC 52 ✓";
  const osc52Payload = Buffer.from(osc52Text).toString("base64");
  await evaluate(
    `window.bcwebmux.write(${JSON.stringify(`printf '\\033]52;c;${osc52Payload}\\007'\r`)})`,
  );
  await waitFor(
    async () =>
      evaluate(
        `(async () => await navigator.clipboard.readText() === ${JSON.stringify(osc52Text)})()`,
      ),
    1500,
    () => "OSC 52 clipboard write failed",
  );
  await evaluate(`window.bcwebmux.write(${JSON.stringify("printf '\\033]52;c;\\007'\r")})`);
  await waitFor(
    async () => evaluate("(async () => await navigator.clipboard.readText() === '')()"),
    1500,
    () => "OSC 52 clipboard clear failed",
  );

  const geometry = await evaluate(`(() => {
    const surface = document.querySelector("#surface");
    const terminal = document.querySelector("#terminal");
    const screen = document.querySelector("#screen");
    const rect = surface.getBoundingClientRect();
    const screenRect = screen.getBoundingClientRect();
    const style = getComputedStyle(terminal);
    const surfaceStyle = getComputedStyle(surface);
    const midpoint = rect.top + rect.height / 2;
    const surfaceCovered = [rect.left + 1, rect.left + rect.width / 2, rect.right - 14].every(x => {
      const element = document.elementFromPoint(x, midpoint);
      return element === surface || surface.contains(element);
    });
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      screenLeft: screenRect.left,
      screenRight: screenRect.right,
      screenWidth: screenRect.width,
      cellWidth: parseFloat(style.getPropertyValue("--cell-width")),
      cellHeight: parseFloat(style.getPropertyValue("--cell-height")),
      touchAction: surfaceStyle.touchAction,
      surfaceCovered,
    };
  })()`);
  const point = (column, row, xFraction = 0.5, yFraction = 0.5) => ({
    x: geometry.left + (column + xFraction) * geometry.cellWidth,
    y: geometry.top + (row + yFraction) * geometry.cellHeight,
  });

  const dispatchMove = async (column, row, buttons = 0, modifiers = 0, xFraction = 0.5) => {
    const pos = point(column, row, xFraction);
    await pageCdp.call("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: pos.x,
      y: pos.y,
      button: buttons ? "left" : "none",
      buttons,
      modifiers,
    });
  };
  const dispatchPress = async (column, row, modifiers = 0, xFraction = 0.5) => {
    const pos = point(column, row, xFraction);
    await pageCdp.call("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: pos.x,
      y: pos.y,
      button: "left",
      buttons: 1,
      modifiers,
      clickCount: 1,
    });
  };
  const dispatchRelease = async (column, row, modifiers = 0, xFraction = 0.5) => {
    const pos = point(column, row, xFraction);
    await pageCdp.call("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: pos.x,
      y: pos.y,
      button: "left",
      buttons: 0,
      modifiers,
      clickCount: 1,
    });
  };

  const transcriptCommand = (mode, expected) => {
    const byteLength = Buffer.byteLength(
      expected.replace(/\\([0-7]{3})/g, (_, octal) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      ),
    );
    return `stty -icanon -echo min 0 time 5; printf '\\033[?${mode}h\\033[?1006h\\033[2J\\033[H\\033[48;2;255;128;0m \\033[0m'; data=$(dd bs=1 count=${byteLength} 2>/dev/null); extra=$(dd bs=1 count=1 2>/dev/null); printf '\\033[?${mode}l\\033[?1006l'; if test "$data" = "$(printf '${expected}')" && test -z "$extra"; then printf '\\033[2J\\033[H\\033[48;2;0;255;0m \\033[0m'; else printf '\\033[2J\\033[H\\033[48;2;255;0;0m \\033[0m'; fi; stty sane\r`;
  };

  const runTranscript = async ({ mode, expected, input }) => {
    await dispatchMove(0, 1);
    await evaluate(`window.bcwebmux.write(${JSON.stringify(transcriptCommand(mode, expected))})`);
    await waitCellColor(0, 0, [255, 128, 0], "mouse transcript fixture did not become ready");
    await input();
    await waitCellColor(0, 0, [0, 255, 0], `mouse mode ${mode} transcript mismatch`);
  };

  await runTranscript({
    mode: 1002,
    expected: "\\033[<0;2;2M\\033[<32;3;2M\\033[<0;3;2m",
    input: async () => {
      await dispatchMove(1, 1);
      await dispatchPress(1, 1);
      await dispatchMove(2, 1, 1);
      await dispatchRelease(2, 1);
    },
  });

  await runTranscript({
    mode: 1003,
    expected: "\\033[<35;2;2M\\033[<0;2;2M\\033[<32;3;2M\\033[<0;3;2m",
    input: async () => {
      await dispatchMove(1, 1);
      await dispatchPress(1, 1);
      await dispatchMove(2, 1, 1);
      await dispatchRelease(2, 1);
    },
  });

  await runTranscript({
    mode: 1002,
    expected: "\\033[<0;2;2M\\033[<0;2;2m",
    input: async () => {
      await evaluate(`(() => {
        window.__bcwCapturedPointer = null;
        document.querySelector("#surface").addEventListener("gotpointercapture", event => {
          window.__bcwCapturedPointer = event.pointerId;
        }, { once: true });
      })()`);
      await dispatchPress(1, 1);
      const pointerId = await waitFor(
        async () => evaluate("window.__bcwCapturedPointer"),
        1000,
        () => "pointer capture was not established",
      );
      await evaluate(`document.querySelector("#surface").releasePointerCapture(${pointerId})`);
      await dispatchRelease(1, 1);
    },
  });

  const touch = point(1, 1);
  const dispatchTouch = async (type) =>
    await evaluate(`(() => {
    document.querySelector("#surface").dispatchEvent(new PointerEvent(${JSON.stringify(type)}, {
      bubbles: true,
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      clientX: ${touch.x},
      clientY: ${touch.y},
      button: ${type === "pointerdown" ? 0 : -1},
      buttons: ${type === "pointerdown" ? 1 : 0},
    }));
  })()`);
  const dispatchTouchClick = async () =>
    await evaluate(`document.querySelector("#surface").dispatchEvent(new MouseEvent("click", {
    bubbles: true,
    clientX: ${touch.x},
    clientY: ${touch.y},
  }))`);
  await runTranscript({
    mode: 1000,
    expected: "\\033[<0;2;2M\\033[<0;2;2m",
    input: async () => {
      const txBeforeShortTouch = await evaluate("window.bcwebmux.state.txBytes");
      await dispatchTouch("pointerdown");
      await dispatchTouch("pointerup");
      await dispatchTouchClick();
      assert.ok(
        await evaluate(`window.bcwebmux.state.txBytes > ${txBeforeShortTouch}`),
        "short touch did not emit its terminal tap",
      );
    },
  });

  const longPressScreen = "printf '\\033[?1000h\\033[2J\\033[H\\033[48;2;255;128;0m \\033[0m'\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(longPressScreen)})`);
  await waitCellColor(0, 0, [255, 128, 0], "long-touch fixture did not render");
  await evaluate("document.querySelector('#input').blur()");
  assert.notEqual(
    await evaluate("document.activeElement === document.querySelector('#input')"),
    true,
    "keyboard input was active before long touch",
  );
  const txBeforeLongTouch = await evaluate("window.bcwebmux.state.txBytes");
  await dispatchTouch("pointerdown");
  await delay(450);
  await dispatchTouch("pointerup");
  await dispatchTouchClick();
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeLongTouch,
    "long touch emitted PTY mouse reports",
  );
  assert.notEqual(
    await evaluate("document.activeElement === document.querySelector('#input')"),
    true,
    "long touch refocused keyboard input",
  );
  await evaluate(
    `window.bcwebmux.write(${JSON.stringify("printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l'\r")})`,
  );

  assert.equal(
    await evaluate("document.querySelector('#text-view').children.length"),
    0,
    "desktop text mirror was activated",
  );
  assert.equal(
    await evaluate("window.bcwebmux.enterSelectionMode()"),
    false,
    "desktop pointer did not remain outside selection mode",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionMode"),
    false,
    "selection mode was entered by desktop pointer",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.softkeysVisible"),
    false,
    "softkeys were visible before coarse pointer mode",
  );
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('#softkeys')).display"),
    "none",
    "softkeys were displayed before coarse pointer mode",
  );
  assert.equal(
    await evaluate("document.querySelector('#softkeys-toggle').getAttribute('aria-pressed')"),
    "false",
    "softkeys toggle was pressed before coarse pointer mode",
  );
  await pageCdp.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await waitFor(
    async () => evaluate("matchMedia('(pointer: coarse)').matches"),
    1500,
    () => "coarse media query did not match",
  );
  await waitFor(
    async () => evaluate("window.bcwebmux.state.softkeysVisible"),
    1500,
    () => "softkeys were not enabled for coarse pointer mode",
  );
  assert.notEqual(
    await evaluate("getComputedStyle(document.querySelector('#softkeys')).display"),
    "none",
    "softkeys were not displayed for coarse pointer mode",
  );
  assert.equal(
    await evaluate("document.querySelector('#softkeys-toggle').getAttribute('aria-pressed')"),
    "true",
    "softkeys toggle was not pressed for coarse pointer mode",
  );
  assert.equal(
    await evaluate("document.querySelector('#text-view').children.length"),
    0,
    "text mirror rows were populated for coarse pointer mode",
  );
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('#text-view')).pointerEvents"),
    "none",
    "text mirror was interactive for coarse pointer mode",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionMode"),
    false,
    "selection mode was active before entering",
  );

  const selectionScreen =
    "printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[2J\\033[H\\033[38;2;240;240;240m\\033[48;2;127;127;127mAé中Z   Q\\033[0m\\033[10;1H'\r";
  const pasteText = "first é中\nsecond line";
  await runTranscript({
    mode: 2004,
    expected: "\\002",
    input: async () => {
      await evaluate("document.querySelector('#softkeys [data-mod=\"2\"]').click()");
      await pageCdp.call("Input.insertText", { text: "b" });
      assert.equal(
        await evaluate(
          "document.querySelector('#softkeys [data-mod=\"2\"]').getAttribute('aria-pressed')",
        ),
        "false",
        "the Ctrl soft modifier did not reset after committed input",
      );
    },
  });
  await evaluate(`navigator.clipboard.writeText(${JSON.stringify(pasteText)})`);
  await runTranscript({
    mode: 2004,
    expected: `\\033[200~${pasteText}\\033[201~`,
    input: async () => {
      const beforePaste = await evaluate("window.bcwebmux.state.txBytes");
      await evaluate("document.querySelector('#paste-button').click()");
      await waitFor(
        async () =>
          evaluate(`document.querySelector('#paste-input').value === ${JSON.stringify(pasteText)}`),
        1500,
        "clipboard text did not reach the paste preview",
      );
      assert.equal(
        await evaluate("window.bcwebmux.state.txBytes"),
        beforePaste,
        "opening the preview sent clipboard text before confirmation",
      );
      await evaluate("document.querySelector('#paste-send').click()");
      assert.equal(await evaluate("document.querySelector('#paste-dialog').open"), false);
    },
  });
  await evaluate(`(() => {
    Object.defineProperty(navigator.clipboard, 'read', {
      configurable: true,
      value: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')),
    });
    Object.defineProperty(navigator.clipboard, 'readText', {
      configurable: true,
      value: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')),
    });
  })()`);
  await runTranscript({
    mode: 2004,
    expected: `\\033[200~${pasteText}\\033[201~`,
    input: async () => {
      const beforePaste = await evaluate("window.bcwebmux.state.txBytes");
      await evaluate("document.querySelector('#paste-button').click()");
      assert.equal(await evaluate("document.activeElement.id"), "paste-input");
      assert.equal(
        await evaluate(`(() => {
        const input = document.querySelector('#paste-input');
        const rect = input.getBoundingClientRect();
        return document.elementFromPoint(rect.left + 8, rect.top + 8) === input;
      })()`),
        true,
        "the native paste field did not receive pointer hits",
      );
      await pageCdp.call("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "v",
        code: "KeyV",
        modifiers: 2,
        windowsVirtualKeyCode: 86,
      });
      await pageCdp.call("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "v",
        code: "KeyV",
        modifiers: 2,
        windowsVirtualKeyCode: 86,
      });
      await waitFor(
        async () =>
          evaluate(`document.querySelector('#paste-input').value === ${JSON.stringify(pasteText)}`),
        1500,
        "native paste failed when clipboard reads were denied",
      );
      assert.equal(
        await evaluate("window.bcwebmux.state.txBytes"),
        beforePaste,
        "editing the paste preview sent PTY input",
      );
      await evaluate("document.querySelector('#paste-send').click()");
    },
  });
  const beforeCancelPaste = await evaluate("window.bcwebmux.state.txBytes");
  await evaluate("document.querySelector('#paste-button').click()");
  await pageCdp.call("Input.insertText", { text: "do not send" });
  await evaluate("document.querySelector('#paste-cancel').click()");
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    beforeCancelPaste,
    "cancelling paste sent PTY input",
  );
  await evaluate("delete navigator.clipboard.readText");

  await evaluate(`(() => {
    Object.defineProperty(navigator.clipboard, 'readText', {
      configurable: true,
      value: () => new Promise(resolve => { window.resolvePasteRead = resolve; }),
    });
    document.querySelector('#paste-button').click();
  })()`);
  await pageCdp.call("Input.insertText", { text: "keep my edit" });
  await evaluate("window.resolvePasteRead('late clipboard text')");
  assert.equal(
    await evaluate("document.querySelector('#paste-input').value"),
    "keep my edit",
    "a delayed clipboard read overwrote the edited preview",
  );
  await evaluate(`(() => {
    document.querySelector('#paste-cancel').click();
    document.querySelector('#paste-button').click();
    window.stalePasteRead = window.resolvePasteRead;
    document.querySelector('#paste-cancel').click();
    document.querySelector('#paste-button').click();
    window.stalePasteRead('cancelled clipboard text');
  })()`);
  assert.equal(
    await evaluate("document.querySelector('#paste-input').value"),
    "",
    "a cancelled clipboard read populated a later preview",
  );
  await evaluate(
    "document.querySelector('#paste-cancel').click(); delete navigator.clipboard.read; delete navigator.clipboard.readText; delete window.resolvePasteRead; delete window.stalePasteRead",
  );

  const png = await sharp({ create: { width: 17, height: 9, channels: 4, background: "#2288dd" } })
    .png()
    .toBuffer();
  await evaluate(`(async () => {
    const blob = new Blob([Uint8Array.from(atob('${png.toString("base64")}'), character => character.charCodeAt(0))], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob, 'text/plain': new Blob(['do not paste the alternate text'], { type: 'text/plain' }) })]);
  })()`);
  const clipboardBytes = Buffer.from(
    await evaluate(`(async () => {
    const item = (await navigator.clipboard.read())[0];
    const bytes = new Uint8Array(await (await item.getType('image/png')).arrayBuffer());
    return btoa(String.fromCharCode(...bytes));
  })()`),
    "base64",
  );
  const imagePreview = async (openPreview) => {
    const before = await evaluate("window.bcwebmux.state.txBytes");
    await openPreview();
    await waitFor(
      async () =>
        evaluate(`(() => {
      const image = document.querySelector('#paste-image');
      return document.querySelector('#paste-dialog').open && !image.hidden && image.complete && image.naturalWidth === 17 && image.naturalHeight === 9 && !document.querySelector('#paste-send').disabled;
    })()`),
      2000,
      "clipboard image did not reach the paste preview",
    );
    const filePath = await evaluate("document.querySelector('#paste-path').textContent");
    assert.ok(path.isAbsolute(filePath) && filePath.endsWith(".png"));
    await assert.rejects(
      stat(filePath),
      { code: "ENOENT" },
      "preview wrote the image before confirmation",
    );
    assert.equal(
      await evaluate("window.bcwebmux.state.txBytes"),
      before,
      "preview sent terminal input before confirmation",
    );
    return filePath;
  };
  const cancelledPath = await imagePreview(() =>
    evaluate("document.querySelector('#paste-button').click()"),
  );
  await evaluate("document.querySelector('#paste-cancel').click()");
  await assert.rejects(stat(cancelledPath), { code: "ENOENT" }, "cancel uploaded the image");

  const failedPath = await imagePreview(() =>
    evaluate("document.querySelector('#paste-button').click()"),
  );
  try {
    await writeFile(failedPath, "existing file", { flag: "wx" });
    const beforeFailure = await evaluate("window.bcwebmux.state.txBytes");
    await evaluate("document.querySelector('#paste-send').click()");
    await waitFor(
      async () =>
        evaluate("document.querySelector('#paste-status').textContent.includes('already exists')"),
      2000,
      "upload failure did not appear in the dialog",
    );
    assert.equal(await evaluate("document.querySelector('#paste-dialog').open"), true);
    assert.equal(
      await evaluate("window.bcwebmux.state.txBytes"),
      beforeFailure,
      "failed upload pasted a path",
    );
    assert.equal(await readFile(failedPath, "utf8"), "existing file");
    await evaluate("document.querySelector('#paste-cancel').click()");
  } finally {
    await rm(failedPath, { force: true });
  }

  for (const action of ["softkey", "browser-paste", "shortcut", "native-field"]) {
    const filePath = await imagePreview(async () => {
      if (action === "softkey") return evaluate("document.querySelector('#paste-button').click()");
      if (action === "native-field") {
        await evaluate(`(() => {
          for (const method of ['read', 'readText']) Object.defineProperty(navigator.clipboard, method, {
            configurable: true, value: () => Promise.reject(new DOMException('Clipboard denied', 'NotAllowedError')),
          });
          document.querySelector('#paste-button').click();
        })()`);
        await pageCdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: ["Paste"] });
        return;
      }
      await evaluate("document.querySelector('#input').focus()");
      if (action === "browser-paste") {
        await pageCdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: ["Paste"] });
      } else {
        await pageCdp.call("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "V",
          code: "KeyV",
          modifiers: 10,
          windowsVirtualKeyCode: 86,
        });
        await pageCdp.call("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "V",
          code: "KeyV",
          modifiers: 10,
          windowsVirtualKeyCode: 86,
        });
      }
    });
    if (action === "native-field")
      await evaluate("delete navigator.clipboard.read; delete navigator.clipboard.readText");
    try {
      await runTranscript({
        mode: 2004,
        expected: `\\033[200~${filePath}\\033[201~`,
        input: async () => {
          await evaluate("document.querySelector('#paste-send').click()");
          await waitFor(
            async () => evaluate("!document.querySelector('#paste-dialog').open"),
            2000,
            "image upload did not finish",
          );
          assert.deepEqual(
            await readFile(filePath),
            clipboardBytes,
            "upload changed the clipboard image bytes",
          );
        },
      });
    } finally {
      await rm(filePath, { force: true });
    }
  }

  const touchLinkScreen =
    "printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[2J\\033[H\\033]8;;https://example.com\\007link link link link\\033]8;;\\007\\033[2;1H\\033[48;2;255;128;0m \\033[0m'\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(touchLinkScreen)})`);
  await waitCellColor(0, 1, [255, 128, 0], "touch link fixture did not render");
  const linkStart = point(1, 0);
  const linkEnd = point(6, 0);
  const dispatchLinkClick = async (position) =>
    evaluate(`document.querySelector('#surface').dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true, clientX: ${position.x}, clientY: ${position.y},
  }))`);
  await pageCdp.call("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...linkStart, id: 22 }],
  });
  await pageCdp.call("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ ...linkEnd, id: 22 }],
  });
  await pageCdp.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await dispatchLinkClick(linkEnd);
  assert.equal(
    await evaluate("document.querySelector('#link-dialog').open"),
    false,
    "swiping across a link opened the link dialog",
  );
  await pageCdp.call("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ ...linkStart, id: 23 }],
  });
  await pageCdp.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await dispatchLinkClick(linkStart);
  await waitFor(
    async () => evaluate("document.querySelector('#link-dialog').open"),
    1500,
    "tapping a link did not open the confirmation dialog",
  );
  await evaluate("document.querySelector('#link-dialog-cancel').click()");

  await evaluate(`window.bcwebmux.write(${JSON.stringify(selectionScreen)})`);
  await waitCellColor(0, 0, [127, 127, 127], "selection fixture did not render");
  const selectionTouch = point(1, 0);
  const txBeforeLongSelection = await evaluate("window.bcwebmux.state.txBytes");
  await pageCdp.call("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: selectionTouch.x, y: selectionTouch.y, id: 17 }],
  });
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionMode === true"),
    1500,
    () => "coarse long press did not enter selection mode directly",
  );
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === 'Aé中Z'"),
    1500,
    () => "first hold did not select a word in Ghostty",
  );
  await waitFor(
    async () =>
      evaluate(`(() => {
    const selection = window.getSelection();
    const textView = document.querySelector("#text-view");
    return selection.rangeCount === 1 &&
      !selection.isCollapsed &&
      textView.contains(selection.getRangeAt(0).commonAncestorContainer);
  })()`),
    1500,
    () => "on-demand mirror did not create a browser selection on first hold",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionText()"),
    "Aé中Z",
    "on-demand browser selection did not match Ghostty word boundaries",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeLongSelection,
    "coarse long press emitted PTY bytes",
  );
  await pageCdp.call("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  assert.equal(
    await evaluate("window.bcwebmux.selectionMode"),
    true,
    "coarse long press selection mode did not remain active",
  );
  await waitFor(
    async () => evaluate("document.querySelector('#text-view').children.length > 0"),
    1500,
    () => "text mirror rows were not populated",
  );
  await evaluate("window.getSelection().removeAllRanges()");
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === null"),
    1500,
    () => "browser selection was not cleared",
  );
  await evaluate(`(() => {
    const cell = document.querySelector('#text-view .text-row[data-row="0"] [data-start="6"]');
    const rect = cell.getBoundingClientRect();
    cell.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 19,
      pointerType: "touch",
      isPrimary: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1,
    }));
  })()`);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === ''"),
    1500,
    () => "coarse whitespace selection did not select three spaces",
  );
  assert.equal(
    await evaluate(`(() => {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const start = range?.startContainer?.parentElement;
    const end = range?.endContainer?.parentElement;
    return range &&
      start?.getAttribute("data-start") === "5" &&
      range.startOffset === 0 &&
      end?.getAttribute("data-end") === "8" &&
      range.endOffset === 1;
  })()`),
    true,
    "coarse whitespace browser selection did not match",
  );
  const whitespaceColors = await Promise.all(
    [4, 5, 6, 7, 8].map((column) => sampleCell(column, 0)),
  );
  assertGray(whitespaceColors[0], "coarse whitespace leading adjacent cell");
  whitespaceColors
    .slice(1, 4)
    .forEach((color, index) => assertDark(color, `coarse whitespace selected cell ${index + 5}`));
  assertGray(whitespaceColors[4], "coarse whitespace trailing adjacent cell");
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeLongSelection,
    "coarse whitespace selection emitted PTY bytes",
  );
  await evaluate("window.getSelection().removeAllRanges()");
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === null"),
    1500,
    () => "coarse whitespace browser selection was not cleared",
  );
  await evaluate(`(() => {
    const cell = document.querySelector('#text-view .text-row[data-row="0"] [data-start="0"]');
    const rect = cell.getBoundingClientRect();
    const clientX = rect.left + rect.width / 2;
    const clientY = rect.bottom + 12;
    const target = document.elementFromPoint(clientX, clientY) || document.querySelector("#surface");
    target.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 18,
      pointerType: "touch",
      isPrimary: true,
      clientX,
      clientY,
      button: 0,
      buttons: 1,
    }));
  })()`);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === 'Aé中Z'"),
    1500,
    () => "coarse selection hit slop did not select the nearby word",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeLongSelection,
    "coarse selection hit slop emitted PTY bytes",
  );
  const rxBytesBeforeSelection = await evaluate("window.bcwebmux.state.rxBytes");
  const rxWireBytesBeforeSelection = await evaluate("window.bcwebmux.state.rxWireBytes");
  await evaluate(`window.bcwebmux.write(${JSON.stringify("printf 'FROZEN_OUTPUT'\r")})`);
  await waitFor(
    async () => evaluate(`window.bcwebmux.state.rxWireBytes > ${rxWireBytesBeforeSelection}`),
    1500,
    () => "selection output was not received",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.rxBytes"),
    rxBytesBeforeSelection,
    "selection mode parsed output while frozen",
  );
  const txBeforeDomSelection = await evaluate("window.bcwebmux.state.txBytes");
  await evaluate(`(() => {
    const first = document.querySelector('#text-view .text-row[data-row="0"] [data-start="1"]');
    const second = document.querySelector('#text-view .text-row[data-row="0"] [data-start="2"]');
    const range = document.createRange();
    range.setStart(first.firstChild, 0);
    range.setEnd(second.firstChild, second.firstChild.length);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  })()`);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === 'é中'"),
    1500,
    () => "DOM selection text mismatch",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeDomSelection,
    "DOM selection emitted PTY bytes",
  );
  await evaluate("window.getSelection().removeAllRanges()");
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === null"),
    1500,
    () => "DOM selection was not cleared",
  );
  assert.equal(
    await evaluate("window.bcwebmux.exitSelectionMode()"),
    true,
    "failed to exit selection mode",
  );
  await waitFor(
    async () => evaluate("document.querySelector('#text-view').children.length === 0"),
    1500,
    () => "text mirror rows were not released after selection mode",
  );
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionMode === false"),
    1500,
    () => "selection mode was not exited",
  );
  await waitFor(
    async () => evaluate(`window.bcwebmux.state.rxBytes > ${rxBytesBeforeSelection}`),
    1500,
    () => "queued selection output was not parsed after exit",
  );
  await pageCdp.call("Emulation.setTouchEmulationEnabled", { enabled: false });
  await waitFor(
    async () => evaluate("!matchMedia('(pointer: coarse)').matches"),
    1500,
    () => "coarse media query did not stop matching",
  );
  await waitFor(
    async () => evaluate("document.querySelector('#text-view').children.length === 0"),
    1500,
    () => "text mirror rows were not released after coarse pointer mode",
  );
  await waitFor(
    async () => evaluate("window.bcwebmux.state.softkeysVisible === false"),
    1500,
    () => "softkeys remained enabled after coarse pointer mode",
  );
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('#softkeys')).display"),
    "none",
    "softkeys remained displayed after coarse pointer mode",
  );
  const txBeforeSelection = await evaluate("window.bcwebmux.state.txBytes");
  await dispatchPress(1, 0, 0, 0.3);
  await dispatchMove(2, 0, 1, 0, 0.8);
  await dispatchRelease(2, 0, 0, 0.8);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === 'é中'"),
    1500,
    () => "direct selection text mismatch",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeSelection,
    "tracking-off selection emitted PTY bytes",
  );
  await evaluate("navigator.clipboard.writeText('sentinel')");
  const txBeforeShortcut = await evaluate("window.bcwebmux.state.txBytes");
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "C",
    code: "KeyC",
    modifiers: 10,
    windowsVirtualKeyCode: 67,
  });
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "C",
    code: "KeyC",
    modifiers: 10,
    windowsVirtualKeyCode: 67,
  });
  await waitFor(
    async () => evaluate("(async () => await navigator.clipboard.readText() === 'é中')()"),
    1500,
    () => "keyboard shortcut did not copy selection",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeShortcut,
    "keyboard shortcut emitted PTY bytes",
  );
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === null"),
    1500,
    () => "copy did not clear selection",
  );
  const unselectedColors = await Promise.all(
    [0, 1, 2, 3, 4].map((column) => sampleCell(column, 0)),
  );
  unselectedColors.forEach((color, column) =>
    assertGray(color, `cell ${column} did not retain its background`),
  );

  await evaluate(
    `window.bcwebmux.write(${JSON.stringify(selectionScreen.replace("?1002l", "?1002h").replace("?1006l", "?1006h"))})`,
  );
  await waitCellColor(0, 0, [127, 127, 127], "Shift selection fixture did not render");
  const txBeforeShiftSelection = await evaluate("window.bcwebmux.state.txBytes");
  await dispatchPress(1, 0, 8, 0.3);
  await dispatchMove(2, 0, 1, 0, 0.8);
  await dispatchRelease(2, 0, 0, 0.8);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === 'é中'"),
    1500,
    () => "Shift override selection text mismatch",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeShiftSelection,
    "Shift selection emitted PTY mouse reports",
  );
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Shift",
    code: "ShiftLeft",
    modifiers: 8,
  });
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Shift",
    code: "ShiftLeft",
    modifiers: 8,
  });
  assert.equal(
    await evaluate("window.bcwebmux.selectionText()"),
    "é中",
    "modifier-only input cleared selection",
  );
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await pageCdp.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === null"),
    1500,
    () => "non-modifier input did not clear selection",
  );

  const tailScreen =
    "printf '\\033[?1002l\\033[?1006l\\033[2J\\033[H\\033[38;2;240;240;240m\\033[48;2;127;127;127mA中Z \\033[0m\\033[10;1H'\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(tailScreen)})`);
  await waitCellColor(0, 0, [127, 127, 127], "wide-tail fixture did not render");
  await dispatchPress(2, 0, 0, 0.2);
  await dispatchMove(2, 0, 1, 0, 0.9);
  await dispatchRelease(2, 0, 0, 0.9);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() !== null"),
    1500,
    () => "wide-tail selection was not created",
  );
  const tailColors = await Promise.all([0, 1, 2, 3].map((column) => sampleCell(column, 0)));
  assertGray(tailColors[0], "wide-tail leading adjacent cell");
  assert.equal(await evaluate("window.bcwebmux.selectionText()"), "中");
  const darkFractions = await selectionBackgroundFractions([1, 2], 0);
  assert.ok(darkFractions[0] > 0.4, `wide-tail glyph lead background: ${darkFractions[0]}`);
  assert.ok(darkFractions[1] > 0.4, `wide-tail glyph tail background: ${darkFractions[1]}`);
  assertGray(tailColors[3], "wide-tail trailing adjacent cell");

  const invisibleScreen =
    "printf '\\033[2J\\033[H\\033[38;2;127;127;127m\\033[48;2;127;127;127mX\\033[38;2;255;255;255mX\\033[0m\\033[10;1H'\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(invisibleScreen)})`);
  await waitCellColor(0, 0, [127, 127, 127], "invisible-text fixture did not render");
  await dispatchPress(0, 0, 0, 0.2);
  await dispatchMove(1, 0, 1, 0, 0.9);
  await dispatchRelease(1, 0, 0, 0.9);
  await waitFor(
    async () => {
      const colors = await Promise.all([sampleCell(0, 0), sampleCell(1, 0)]);
      return colors.every((color) => color.every((channel) => channel < 60));
    },
    1500,
    () => "adaptive selection background did not render",
  );
  const brightPixels = await evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const image = await window.bcwebmux.readPixels();
    const canvas = document.querySelector("#screen");
    const terminal = document.querySelector("#terminal");
    const style = getComputedStyle(terminal);
    const sx = image.width / canvas.clientWidth;
    const sy = image.height / canvas.clientHeight;
    const cw = parseFloat(style.getPropertyValue("--cell-width")) * sx;
    const ch = parseFloat(style.getPropertyValue("--cell-height")) * sy;
    const count = column => {
      let total = 0;
      for (let y = 0; y < Math.floor(ch); y += 1) for (let x = Math.floor(column * cw); x < Math.floor((column + 1) * cw); x += 1) {
        const offset = (y * image.width + x) * 4;
        if (image.data[offset] > 180 && image.data[offset + 1] > 180 && image.data[offset + 2] > 180) total += 1;
      }
      return total;
    };
    return [count(0), count(1)];
  })()`);
  assert.equal(brightPixels[0], 0, "selection revealed intentionally invisible text");
  assert.ok(brightPixels[1] > 2, "selection did not preserve visible glyph contrast");

  const emptySelectionScreen =
    "printf '\\033[?1000l\\033[?1002l\\033[?1003l\\033[?1006l\\033[2J\\033[H\\033[1;6H\\033[48;2;255;128;0m \\033[0m\\033[10;1H'\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(emptySelectionScreen)})`);
  await waitCellColor(5, 0, [255, 128, 0], "empty-selection fixture did not render");
  await dispatchPress(0, 0, 0, 0.3);
  await dispatchMove(1, 0, 1, 0, 0.8);
  await dispatchRelease(1, 0, 0, 0.8);
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionText() === ''"),
    1500,
    () => "empty selection was not created",
  );

  const scrollbarScreen = "printf '\\033[?1003h\\033[2J\\033[H'; seq 1 100\r";
  await evaluate(`window.bcwebmux.write(${JSON.stringify(scrollbarScreen)})`);
  await waitFor(
    async () =>
      evaluate(`(() => {
    const state = window.bcwebmux.state;
    return state.scrollTotal > state.scrollLength &&
      state.viewportMode === "active" &&
      state.scrollOffset + state.scrollLength === state.scrollTotal &&
      !document.querySelector("#scrollbar").hidden;
  })()`),
    3000,
    () => "semantic scrollback did not reach the bottom",
  );
  await waitFor(
    async () =>
      evaluate("document.querySelector('#scrollbar')?.getAttribute('data-autohidden') === 'true'"),
    6500,
    () => "semantic scrollbar did not autohide",
  );
  await waitFor(
    async () =>
      evaluate(
        "parseFloat(getComputedStyle(document.querySelector('#scrollbar')).opacity) <= 0.01",
      ),
    1500,
    () => "semantic scrollbar did not become visually hidden",
  );
  assert.ok(
    Math.abs(geometry.screenLeft - geometry.left) <= 1,
    "screen left did not match surface",
  );
  assert.ok(
    Math.abs(geometry.screenRight - geometry.right) <= 1,
    "screen right did not match surface",
  );
  assert.ok(
    Math.abs(geometry.screenWidth - geometry.width) <= 1,
    "screen width did not match surface",
  );
  assert.equal(geometry.touchAction, "none", "surface touch-action was not none");
  assert.equal(geometry.surfaceCovered, true, "surface does not cover the viewport");
  const txBeforeScrollbar = await evaluate("window.bcwebmux.state.txBytes");
  const selectionBeforeScrollbar = await evaluate("window.bcwebmux.selectionText()");
  const scrollbarMetrics = await evaluate(`(() => {
    const rect = document.querySelector("#scrollbar").getBoundingClientRect();
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  })()`);
  const scrollbarX = scrollbarMetrics.left + scrollbarMetrics.width / 2;
  const scrollbarY = scrollbarMetrics.top + scrollbarMetrics.height * 0.2;
  const offsetBeforeScrollbar = await evaluate("window.bcwebmux.state.scrollOffset");
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: scrollbarX,
    y: scrollbarY,
    button: "none",
    buttons: 0,
    modifiers: 0,
  });
  await waitFor(
    async () => evaluate("!document.querySelector('#scrollbar')?.hasAttribute('data-autohidden')"),
    1500,
    () => "semantic scrollbar hover did not reveal it",
  );
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: scrollbarX,
    y: scrollbarY,
    button: "left",
    buttons: 1,
    modifiers: 0,
    clickCount: 1,
  });
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: scrollbarX,
    y: scrollbarY,
    button: "left",
    buttons: 0,
    modifiers: 0,
    clickCount: 1,
  });
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.scrollOffset < ${offsetBeforeScrollbar} &&
    ["pinned", "top"].includes(window.bcwebmux.state.viewportMode)`),
    1500,
    () => "semantic scrollbar track click did not scroll",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeScrollbar,
    "scrollbar click emitted mouse reports",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionText()"),
    selectionBeforeScrollbar,
    "scrollbar click changed local selection",
  );
  const thumbMetrics = await evaluate(`(() => {
    const bar = document.querySelector("#scrollbar").getBoundingClientRect();
    const thumb = document.querySelector("#scrollbar-thumb").getBoundingClientRect();
    return {
      offset: window.bcwebmux.state.scrollOffset,
      barTop: bar.top,
      barBottom: bar.bottom,
      thumbTop: thumb.top,
      thumbHeight: thumb.height,
    };
  })()`);
  const thumbCenterY = thumbMetrics.thumbTop + thumbMetrics.thumbHeight / 2;
  const thumbDragY = Math.min(
    thumbMetrics.barBottom - thumbMetrics.thumbHeight / 2,
    thumbCenterY + 60,
  );
  const txBeforeThumbDrag = await evaluate("window.bcwebmux.state.txBytes");
  const selectionBeforeThumbDrag = await evaluate("window.bcwebmux.selectionText()");
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: scrollbarX,
    y: thumbCenterY,
    button: "none",
    buttons: 0,
    modifiers: 0,
  });
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: scrollbarX,
    y: thumbCenterY,
    button: "left",
    buttons: 1,
    modifiers: 0,
    clickCount: 1,
  });
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: scrollbarX,
    y: thumbDragY,
    button: "left",
    buttons: 1,
    modifiers: 0,
  });
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: scrollbarX,
    y: thumbDragY,
    button: "left",
    buttons: 0,
    modifiers: 0,
    clickCount: 1,
  });
  await waitFor(
    async () => evaluate(`window.bcwebmux.state.scrollOffset !== ${thumbMetrics.offset}`),
    1500,
    () => "semantic scrollbar thumb drag did not scroll",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeThumbDrag,
    "scrollbar thumb drag emitted mouse reports",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionText()"),
    selectionBeforeThumbDrag,
    "scrollbar thumb drag changed local selection",
  );
  await evaluate(`window.bcwebmux.write(${JSON.stringify("printf '\\033[?1003l'\r")})`);
  await evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await evaluate(`document.querySelector("#scrollbar").dispatchEvent(new KeyboardEvent("keydown", {
    key: "End",
    code: "End",
    bubbles: true,
    cancelable: true,
  }))`);
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.viewportMode === "active" &&
    window.bcwebmux.state.scrollOffset + window.bcwebmux.state.scrollLength === window.bcwebmux.state.scrollTotal`),
    1500,
    () => "semantic End key did not reach the bottom",
  );
  const offsetBeforeWheel = await evaluate("window.bcwebmux.state.scrollOffset");
  const txBeforeWheel = await evaluate("window.bcwebmux.state.txBytes");
  await pageCdp.call("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: (geometry.left + geometry.right) / 2,
    y: (geometry.top + geometry.bottom) / 2,
    deltaX: 0,
    deltaY: -240,
  });
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.scrollOffset < ${offsetBeforeWheel} &&
    ["pinned", "top"].includes(window.bcwebmux.state.viewportMode)`),
    1500,
    () => "semantic mouse wheel did not scroll the viewport",
  );
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeWheel,
    "mouse wheel emitted a PTY mouse report",
  );
  await pageCdp.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await evaluate(`document.querySelector("#scrollbar").dispatchEvent(new KeyboardEvent("keydown", {
    key: "End",
    code: "End",
    bubbles: true,
    cancelable: true,
  }))`);
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.viewportMode === "active" &&
    window.bcwebmux.state.scrollOffset + window.bcwebmux.state.scrollLength === window.bcwebmux.state.scrollTotal`),
    1500,
    () => "touch-scroll End key did not reach the bottom",
  );
  const txBeforeTouchScroll = await evaluate("window.bcwebmux.state.txBytes");
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.softkeysVisible &&
      window.bcwebmux.state.scrollLength === Math.floor(
        window.bcwebmux.state.viewportHeight / window.bcwebmux.state.physicalCellHeight)`),
    1500,
    () => "touch viewport resize did not reach the terminal frame",
  );
  for (const { inset, rowFraction } of [
    { inset: 0, rowFraction: 0.5 },
    { inset: 24, rowFraction: -0.5 },
    { inset: 24, rowFraction: 0.5 },
  ]) {
    const beforeSafeTouch = await evaluate("window.bcwebmux.state.scrollOffset");
    const safeTouch = await evaluate(`(() => {
      const surface = document.querySelector("#surface");
      surface.style.setProperty("--touch-scroll-safe-inset-top", "${inset}px");
      const rect = document.querySelector("#screen").getBoundingClientRect();
      const rowHeight = parseFloat(getComputedStyle(document.querySelector("#terminal")).getPropertyValue("--cell-height"));
      return { x: (rect.left + rect.right) / 2, y: ${inset} + ${rowFraction} * rowHeight };
    })()`);
    await pageCdp.call("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...safeTouch, id: 73 }],
    });
    await delay(20);
    await pageCdp.call("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: safeTouch.x, y: safeTouch.y + 100, id: 73 }],
    });
    await pageCdp.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await delay(120);
    assert.equal(
      await evaluate("window.bcwebmux.state.scrollOffset"),
      beforeSafeTouch,
      `touch starting in the top safe area plus one row scrolled with inset ${inset}`,
    );
    assert.equal(
      await evaluate("window.bcwebmux.state.txBytes"),
      txBeforeTouchScroll,
      "blocked touch scroll emitted PTY input",
    );
  }
  await evaluate(
    'document.querySelector("#surface").style.removeProperty("--touch-scroll-safe-inset-top")',
  );
  await evaluate(`(() => {
    const surface = document.querySelector("#surface");
    const x = (${geometry.left} + ${geometry.right}) / 2;
    const centerY = (${geometry.top} + ${geometry.bottom}) / 2;
    window.__dispatchScrollTouch = (type, clientY, button, buttons) => surface.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 71,
      pointerType: "touch",
      isPrimary: true,
      clientX: x,
      clientY,
      button,
      buttons,
    }));
    window.__dispatchScrollTouch("pointerdown", centerY, 0, 1);
  })()`);
  await delay(20);
  await evaluate(
    `window.__dispatchScrollTouch("pointermove", (${geometry.top} + ${geometry.bottom}) / 2 + 10, -1, 1)`,
  );
  await evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  const offsetBeforeMomentum = await evaluate("window.bcwebmux.state.scrollOffset");
  await evaluate(
    `window.__dispatchScrollTouch("pointerup", (${geometry.top} + ${geometry.bottom}) / 2 + 10, -1, 0)`,
  );
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.scrollOffset < ${offsetBeforeMomentum} &&
    ["pinned", "top"].includes(window.bcwebmux.state.viewportMode)`),
    1500,
    () => "touch inertia did not continue after pointerup",
  );
  await evaluate("delete window.__dispatchScrollTouch");
  assert.equal(
    await evaluate("window.bcwebmux.state.txBytes"),
    txBeforeTouchScroll,
    "touch scroll emitted a PTY mouse report",
  );
  await evaluate(`document.querySelector("#scrollbar").dispatchEvent(new KeyboardEvent("keydown", {
    key: "End",
    code: "End",
    bubbles: true,
    cancelable: true,
  }))`);
  await waitFor(
    async () =>
      evaluate(`window.bcwebmux.state.viewportMode === "active" &&
    window.bcwebmux.state.scrollOffset + window.bcwebmux.state.scrollLength === window.bcwebmux.state.scrollTotal`),
    1500,
    () => "touch-scroll End key did not reach the bottom",
  );
  assert.notEqual(
    await evaluate("getComputedStyle(document.querySelector('#selection-button')).display"),
    "none",
    "selection button was not displayed",
  );
  assert.equal(
    await evaluate(`(() => {
    const button = document.querySelector("#selection-button");
    const controls = document.querySelector("#terminal-controls");
    return Boolean(button.querySelector("svg")) &&
      button.textContent.trim() === "" &&
      Math.abs(button.getBoundingClientRect().left - controls.getBoundingClientRect().left) <= 8;
  })()`),
    true,
    "selection button was not a left-aligned icon-only control",
  );
  assert.equal(
    await evaluate(`(() => {
    const selectionButton = document.querySelector("#selection-button");
    const softkeysToggle = document.querySelector("#softkeys-toggle");
    const actions = selectionButton.parentElement;
    const gap = parseFloat(getComputedStyle(actions).columnGap || getComputedStyle(actions).gap) || 0;
    const selectionRect = selectionButton.getBoundingClientRect();
    const toggleRect = softkeysToggle.getBoundingClientRect();
    return actions.id === "terminal-actions" &&
      selectionButton.nextElementSibling === softkeysToggle &&
      Boolean(softkeysToggle.querySelector("svg")) &&
      softkeysToggle.textContent.trim() === "" &&
      getComputedStyle(softkeysToggle).display !== "none" &&
      softkeysToggle.getAttribute("aria-pressed") === "true" &&
      toggleRect.left >= selectionRect.right &&
      toggleRect.left - selectionRect.right <= gap + 1;
  })()`),
    true,
    "softkeys toggle was not positioned after the selection button",
  );
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('#text-view')).pointerEvents"),
    "none",
    "native selection mirror was active before selection mode",
  );
  assert.equal(
    await evaluate("document.querySelector('#text-view').children.length"),
    0,
    "native selection mirror was active before selection mode",
  );
  assert.equal(
    await evaluate("window.bcwebmux.selectionMode"),
    false,
    "selection mode was active before button toggle",
  );
  await evaluate("document.querySelector('#selection-button').click()");
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionMode === true"),
    1500,
    () => "selection mode was not entered by button",
  );
  await waitFor(
    async () => evaluate("document.querySelector('#text-view').children.length > 0"),
    1500,
    () => "text mirror rows were not populated by button",
  );
  const coarseHitTarget = await evaluate(`(() => {
    const element = document.elementFromPoint(${point(1, 1).x}, ${point(1, 1).y});
    const textView = document.querySelector("#text-view");
    return element === textView || textView.contains(element);
  })()`);
  assert.ok(coarseHitTarget, "coarse pointer hit target was not #text-view");
  assert.notEqual(
    await evaluate("getComputedStyle(document.querySelector('#text-view')).pointerEvents"),
    "none",
  );
  assert.equal(
    await evaluate("getComputedStyle(document.querySelector('#input')).pointerEvents"),
    "none",
  );
  await evaluate("document.querySelector('#selection-button').click()");
  await waitFor(
    async () => evaluate("window.bcwebmux.selectionMode === false"),
    1500,
    () => "selection mode was not exited by button",
  );

  const exceptions = pageCdp.events.filter((event) => event.method === "Runtime.exceptionThrown");
  assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
  console.log(JSON.stringify({ mouseSelection: "ok", selectedText: "é中", brightPixels }));

  async function evaluate(expression) {
    const response = await pageCdp.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.exceptionDetails)
      throw new Error(
        response.exceptionDetails.exception?.description || "browser evaluation failed",
      );
    return response.result.value;
  }

  async function selectionBackgroundFractions(columns, row) {
    return evaluate(`(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const image = await window.bcwebmux.readPixels();
      const canvas = document.querySelector("#screen");
      const style = getComputedStyle(document.querySelector("#terminal"));
      const cw = parseFloat(style.getPropertyValue("--cell-width")) * image.width / canvas.clientWidth;
      const ch = parseFloat(style.getPropertyValue("--cell-height")) * image.height / canvas.clientHeight;
      return ${JSON.stringify(columns)}.map(column => {
        let dark = 0, count = 0;
        for (let y = Math.floor(${row} * ch); y < Math.floor((${row} + 1) * ch); y++)
          for (let x = Math.floor(column * cw); x < Math.floor((column + 1) * cw); x++) {
            const i = (y * image.width + x) * 4;
            if (image.data[i] < 60 && image.data[i + 1] < 60 && image.data[i + 2] < 60) dark++;
            count++;
          }
        return dark / count;
      });
    })()`);
  }

  async function sampleCell(column, row) {
    return evaluate(`(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const image = await window.bcwebmux.readPixels();
      const canvas = document.querySelector("#screen");
      const terminal = document.querySelector("#terminal");
      const style = getComputedStyle(terminal);
      const sx = image.width / canvas.clientWidth;
      const sy = image.height / canvas.clientHeight;
      const cw = parseFloat(style.getPropertyValue("--cell-width")) * sx;
      const ch = parseFloat(style.getPropertyValue("--cell-height")) * sy;
      const x0 = Math.floor((${column} + 0.05) * cw);
      const x1 = Math.max(x0 + 1, Math.floor((${column} + 0.20) * cw));
      const y0 = Math.floor((${row} + 0.05) * ch);
      const y1 = Math.max(y0 + 1, Math.floor((${row} + 0.20) * ch));
      let r = 0, g = 0, b = 0, count = 0;
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
        const offset = (y * image.width + x) * 4;
        r += image.data[offset]; g += image.data[offset + 1]; b += image.data[offset + 2]; count += 1;
      }
      return [r / count, g / count, b / count];
    })()`);
  }

  async function waitCellColor(column, row, expected, message) {
    return waitFor(
      async () => {
        const color = await sampleCell(column, row);
        return color.every((channel, index) => Math.abs(channel - expected[index]) < 40)
          ? color
          : false;
      },
      3000,
      () => message,
    );
  }
} finally {
  pageCdp?.close();
  browserCdp?.close();
  await terminateProcess(chromium);
  await terminateProcess(server);
  await terminateProcess(daemon);
  await rm(profile, { recursive: true, force: true });
}

function assertDark(color, label) {
  assert.ok(
    color.every((channel) => channel < 60),
    `${label} was not selected: ${color}`,
  );
}

function assertGray(color, label) {
  assert.ok(
    color.every((channel) => channel > 75 && channel < 180),
    `${label} did not retain its background: ${color}`,
  );
}
