// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { webTestDaemon } from "../support/daemon.mjs";
import { Cdp, delay, freePort, terminateProcess, waitFor } from "../support/index.mjs";
import { resolveServerPath, resolveWebRoot } from "../support/paths.mjs";

const serverPath = resolveServerPath(process.argv[2]);
const webRoot = resolveWebRoot(process.argv[3]);
const backends = process.env.RENDER_BACKEND ? [process.env.RENDER_BACKEND] : ["webgpu", "webgl2"];

for (const backend of backends) await run(backend);

async function run(backend) {
  const profile = await mkdtemp(path.join(os.tmpdir(), "bcwebmux-mobile-kb-"));
  const port = await freePort();
  const debugPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let server;
  let daemon;
  let chromium;
  let page;
  let log = "";

  const evaluate = async (expression) => {
    const response = await page.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description || "browser evaluation failed",
      );
    }
    return response.result.value;
  };
  const until = (expression, message) =>
    waitFor(
      async () => {
        const error = await evaluate("window.bcwebmux?.state.gpuError");
        if (error) throw new Error(error);
        return Boolean(await evaluate(expression));
      },
      12000,
      message,
    );

  try {
    const shell = path.join(profile, "shell");
    await writeFile(
      shell,
      [
        "#!/bin/sh",
        "stty -echo",
        "export ENV=/dev/null BASH_ENV=/dev/null PS1=''",
        "printf '\\033]0;Mobile KB\\007'",
        "exec /bin/sh -i",
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    daemon = webTestDaemon(serverPath, profile, shell);
    await daemon.start();
    server = spawn(
      serverPath,
      [
        "--config",
        "/dev/null",
        "--auth=false",
        "--session-socket",
        daemon.socket,
        "--web-root",
        webRoot,
        "--listen",
        `127.0.0.1:${port}`,
        "--origin",
        base,
      ],
      { stdio: ["ignore", "pipe", "pipe"], detached: true, env: daemon.env },
    );
    server.detachedGroup = true;
    server.stdout.on("data", (chunk) => {
      log += chunk;
    });
    server.stderr.on("data", (chunk) => {
      log += chunk;
    });
    await waitFor(
      async () => (await fetch(`${base}/api/server`).catch(() => null))?.ok,
      10000,
      () => `server did not start: ${log}`,
    );

    chromium = spawn(
      process.env.CHROMIUM || "chromium",
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--window-size=390,844",
        "--force-device-scale-factor=2",
        "--enable-unsafe-webgpu",
        "--use-angle=vulkan",
        "--ignore-gpu-blocklist",
        "--enable-features=Vulkan",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: "ignore", detached: true },
    );
    chromium.detachedGroup = true;
    const target = await waitFor(
      async () => {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
        return response?.ok && (await response.json()).find((entry) => entry.type === "page");
      },
      15000,
      "Chromium did not expose a page",
    );
    page = await Cdp.connect(target.webSocketDebuggerUrl);
    await page.call("Page.enable");
    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await page.call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await page.call("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "hover", value: "none" },
        { name: "pointer", value: "coarse" },
      ],
    });
    await page.call("Page.addScriptToEvaluateOnNewDocument", {
      source: `localStorage.setItem('bcwebmux.settings.v1', JSON.stringify({
        selected: 'custom',
        custom: { background: '#240000' },
        renderer: 'canvas',
        grainStrength: 0,
        perfMode: 'off',
      }));`,
    });

    await page.call("Page.navigate", {
      url: `${base}/?session-test=1&renderer=canvas&backend=${backend}`,
    });
    await until(
      "window.bcwebmux?.connected && document.title === 'Mobile KB'",
      "terminal did not connect",
    );
    await until("window.bcwebmux.state.gpuFrames > 0", "initial frame did not render");
    assert.equal(await evaluate("window.bcwebmux.state.backend"), backend);
    await evaluate("document.querySelector('#notification-dialog-later')?.click()");

    // 1. Default mode is "pan", and Settings exposes "TEXT & INPUT" tab with Virtual keyboard toggle
    assert.equal(await evaluate("window.bcwebmux.state.keyboardViewportMode"), "pan");
    const settingsCheck = await evaluate(`(() => {
      document.querySelector("#settings-button").click();
      const tab = document.querySelector("#settings-tab-font");
      tab.click();
      const panRadio = document.querySelector('input[name="keyboardViewportMode"][value="pan"]');
      const resizeRadio = document.querySelector('input[name="keyboardViewportMode"][value="resize"]');
      const result = {
        tabLabel: tab.textContent.trim(),
        panChecked: panRadio?.checked === true,
        resizeChecked: resizeRadio?.checked === true,
        panelVisible: document.querySelector("#settings-panel-font").hidden === false,
      };
      document.querySelector("#settings-close").click();
      return result;
    })()`);
    assert.deepEqual(settingsCheck, {
      tabLabel: "TEXT & INPUT",
      panChecked: true,
      resizeChecked: false,
      panelVisible: true,
    });

    // Clear terminal and install a SIGWINCH counter inside the interactive shell
    await evaluate(
      `window.bcwebmux.write(${JSON.stringify("WINCH_COUNT=0; trap 'WINCH_COUNT=$((WINCH_COUNT + 1))' WINCH; printf '\\033[2J\\033[HTOP-READY\\n'\n")})`,
    );
    await until(
      "window.bcwebmux.sessionText().includes('TOP-READY')",
      "shell did not print TOP-READY",
    );

    const baseline = await evaluate(`(() => {
      const screen = document.querySelector("#screen");
      const viewport = document.querySelector("#terminal-viewport");
      const chrome = document.querySelector("#terminal-chrome");
      return {
        cols: window.bcwebmux.state.cols,
        rows: window.bcwebmux.state.rows,
        canvasHeight: screen.height,
        viewportHeight: viewport.getBoundingClientRect().height,
        chromeBottom: chrome.getBoundingClientRect().bottom,
      };
    })()`);
    assert.ok(baseline.rows >= 30, `expected mobile portrait rows >= 30, got ${baseline.rows}`);

    // 2. Open virtual keyboard (320px) in PAN mode while cursor is near top
    await evaluate("window.bcwebmux.setKeyboardOcclusion({ height: 320 })");
    await delay(120);

    const topPanState = await evaluate(`(() => {
      const screen = document.querySelector("#screen");
      const viewport = document.querySelector("#terminal-viewport");
      const chrome = document.querySelector("#terminal-chrome");
      return {
        cols: window.bcwebmux.state.cols,
        rows: window.bcwebmux.state.rows,
        panActive: window.bcwebmux.state.panActive,
        panOffsetPx: window.bcwebmux.state.panOffsetPx,
        panMaxPx: window.bcwebmux.state.panMaxPx,
        canvasHeight: screen.height,
        viewportHeight: viewport.getBoundingClientRect().height,
        chromeBottom: chrome.getBoundingClientRect().bottom,
      };
    })()`);
    assert.equal(topPanState.cols, baseline.cols, "PAN mode changed cols");
    assert.equal(topPanState.rows, baseline.rows, "PAN mode WINCHed rows");
    assert.equal(topPanState.canvasHeight, baseline.canvasHeight, "PAN mode resized canvas");
    assert.equal(topPanState.panActive, true, "PAN mode did not activate");
    assert.equal(topPanState.panOffsetPx, 0, "cursor near top should not shift pane");
    assert.ok(topPanState.panMaxPx > 250, `expected panMaxPx > 250, got ${topPanState.panMaxPx}`);
    assert.ok(
      Math.abs(topPanState.chromeBottom - (844 - 320)) <= 1,
      `chrome did not sit above keyboard: bottom=${topPanState.chromeBottom}`,
    );

    // Emit OSC 7501 progress=85 while cursor is near top (panOffsetPx === 0) and
    // verify the GPU progress bar renders at the visual bottom edge (mid-canvas),
    // NOT at the occluded physical canvas bottom.
    const framesBeforeTopProgress = await evaluate("window.bcwebmux.state.gpuFrames");
    await evaluate(
      `window.bcwebmux.write(${JSON.stringify("printf '\\033]7501;state=working:progress=85\\007'\n")})`,
    );
    await until(
      `document.querySelector('#terminal-progress').getAttribute('aria-valuenow') === '85' && window.bcwebmux.state.gpuFrames > ${framesBeforeTopProgress}`,
      "progress bar did not present while panned at top",
    );
    await evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );

    const topProgressPixels = await evaluate(`(async () => {
      const shot = await window.bcwebmux.readPixels();
      const viewport = document.querySelector("#terminal-viewport").getBoundingClientRect();
      const dpr = shot.height / document.querySelector("#screen").getBoundingClientRect().height;
      const visualBottomY = Math.round(viewport.height * dpr);
      const sampleRow = (y) => {
        const clampedY = Math.max(0, Math.min(shot.height - 1, y));
        let nonBg = 0;
        for (let x = 0; x < Math.floor(shot.width * 0.8); x += 8) {
          const i = (clampedY * shot.width + x) * 4;
          const r = shot.data[i], g = shot.data[i + 1], b = shot.data[i + 2];
          // Background is #240000 (36, 0, 0); progress bar lifts luminance significantly.
          if (r > 60 || g > 20 || b > 20) nonBg++;
        }
        return nonBg;
      };
      return {
        visualBottomY,
        canvasHeight: shot.height,
        barBandNonBg: sampleRow(visualBottomY - 3),
        aboveBarNonBg: sampleRow(visualBottomY - 40),
        physicalBottomNonBg: sampleRow(shot.height - 3),
      };
    })()`);
    assert.ok(
      topProgressPixels.barBandNonBg > 20,
      `[${backend}] progress bar missing at visual bottom y=${topProgressPixels.visualBottomY}: ${JSON.stringify(topProgressPixels)}`,
    );
    assert.equal(
      topProgressPixels.physicalBottomNonBg,
      0,
      `[${backend}] progress bar leaked to occluded physical canvas bottom: ${JSON.stringify(topProgressPixels)}`,
    );

    // 3. Push cursor to bottom of screen -> pane translates upward to keep cursor visible
    await evaluate(
      `window.bcwebmux.write("i=1; while [ $i -le 60 ]; do printf 'LINE-%02d\\\\n' $i; i=$((i+1)); done; printf 'BOTTOM-PROMPT> '\\n")`,
    );
    await until(
      "window.bcwebmux.sessionText().includes('BOTTOM-PROMPT>') && window.bcwebmux.state.panOffsetPx > 200",
      "pane did not pan upward when cursor moved to bottom",
    );

    const bottomPanState = await evaluate(`(() => {
      const screen = document.querySelector("#screen");
      const surface = document.querySelector("#surface");
      const viewport = document.querySelector("#terminal-viewport");
      return {
        cols: window.bcwebmux.state.cols,
        rows: window.bcwebmux.state.rows,
        canvasHeight: screen.height,
        panOffsetPx: window.bcwebmux.state.panOffsetPx,
        panMaxPx: window.bcwebmux.state.panMaxPx,
        surfaceTop: surface.getBoundingClientRect().top,
        viewportTop: viewport.getBoundingClientRect().top,
        clippedTop: viewport.dataset.panClippedTop,
        clippedBottom: viewport.dataset.panClippedBottom,
      };
    })()`);
    assert.equal(bottomPanState.rows, baseline.rows, "rows changed after panning to bottom");
    assert.equal(bottomPanState.canvasHeight, baseline.canvasHeight, "canvas resized on pan");
    assert.ok(
      Math.abs(bottomPanState.panOffsetPx - bottomPanState.panMaxPx) <= 1,
      `expected full pan to bottom: ${JSON.stringify(bottomPanState)}`,
    );
    assert.ok(
      Math.abs(
        bottomPanState.surfaceTop - (bottomPanState.viewportTop - bottomPanState.panOffsetPx),
      ) <= 1,
      `surface transform mismatch: ${JSON.stringify(bottomPanState)}`,
    );
    assert.equal(bottomPanState.clippedTop, "true");
    assert.equal(bottomPanState.clippedBottom, "false");

    // Verify progress bar moved to the bottom of the canvas now that canvas bottom is visual bottom
    await evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    const bottomProgressPixels = await evaluate(`(async () => {
      const shot = await window.bcwebmux.readPixels();
      let nonBg = 0;
      const y = shot.height - 3;
      for (let x = 0; x < Math.floor(shot.width * 0.8); x += 8) {
        const i = (y * shot.width + x) * 4;
        if (shot.data[i] > 60 || shot.data[i + 1] > 20 || shot.data[i + 2] > 20) nonBg++;
      }
      return { nonBg, height: shot.height };
    })()`);
    assert.ok(
      bottomProgressPixels.nonBg > 20,
      `[${backend}] progress bar missing at canvas bottom when panned to bottom: ${JSON.stringify(bottomProgressPixels)}`,
    );

    // 4. Touch drag downward peeks clipped top rows, then typing snaps back to cursor
    const beforePeek = bottomPanState.panOffsetPx;
    await evaluate(`(() => {
      const surface = document.querySelector("#surface");
      const emit = (type, clientY) => surface.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 7,
        pointerType: "touch",
        isPrimary: true,
        clientX: 120,
        clientY,
      }));
      emit("pointerdown", 120);
      emit("pointermove", 140);
      emit("pointermove", 240);
      emit("pointerup", 240);
    })()`);
    await until(
      `window.bcwebmux.state.panOffsetPx < ${beforePeek - 50}`,
      "touch drag down did not peek clipped top rows",
    );
    // Typing re-engages cursor follow and snaps back to bottom
    await evaluate(`window.bcwebmux.write("printf 'AFTER-PEEK\\\\n'\\n")`);
    await until(
      `window.bcwebmux.sessionText().includes('AFTER-PEEK') && Math.abs(window.bcwebmux.state.panOffsetPx - window.bcwebmux.state.panMaxPx) <= 1`,
      "typing did not re-engage cursor follow after manual peek",
    );

    // 5. Verify ZERO SIGWINCH arrived in the PTY across the entire PAN workflow
    await evaluate("window.bcwebmux.setKeyboardOcclusion(null)");
    await delay(120);
    assert.equal(await evaluate("window.bcwebmux.state.panActive"), false);
    assert.equal(await evaluate("window.bcwebmux.state.panOffsetPx"), 0);
    await evaluate(`window.bcwebmux.write("printf 'WINCH_IS=%s\\\\n' \\"$WINCH_COUNT\\"\\n")`);
    await until(
      "window.bcwebmux.sessionText().includes('WINCH_IS=')",
      "shell did not report WINCH_COUNT",
    );
    const winchReportPan = await evaluate("window.bcwebmux.sessionText()");
    assert.ok(
      winchReportPan.includes("WINCH_IS=0"),
      `[${backend}] expected WINCH_IS=0 in PAN mode, got:\n${winchReportPan}`,
    );

    // 5b. Real layout-viewport shrink in PAN mode (matches Firefox Android fullscreen PWA)
    await evaluate("document.querySelector('#input').focus()");
    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 524,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await until(
      "window.bcwebmux.state.panActive === true && window.bcwebmux.state.panOffsetPx > 200",
      "PAN mode did not activate on real layout-viewport shrink",
    );
    const realPanState = await evaluate(`(() => {
      const screen = document.querySelector("#screen");
      const chrome = document.querySelector("#terminal-chrome");
      return {
        cols: window.bcwebmux.state.cols,
        rows: window.bcwebmux.state.rows,
        panActive: window.bcwebmux.state.panActive,
        panOffsetPx: window.bcwebmux.state.panOffsetPx,
        panMaxPx: window.bcwebmux.state.panMaxPx,
        canvasHeight: screen.height,
        chromeBottom: chrome.getBoundingClientRect().bottom,
      };
    })()`);
    assert.equal(realPanState.cols, baseline.cols, "real shrink changed cols in PAN mode");
    assert.equal(realPanState.rows, baseline.rows, "real shrink changed rows in PAN mode");
    assert.equal(
      realPanState.canvasHeight,
      baseline.canvasHeight,
      "real shrink resized canvas in PAN mode",
    );
    assert.ok(
      Math.abs(realPanState.chromeBottom - 524) <= 1,
      `real shrink double-subtracted chrome bottom in PAN mode: ${realPanState.chromeBottom}`,
    );
    assert.ok(
      Math.abs(realPanState.panOffsetPx - realPanState.panMaxPx) <= 1,
      `real shrink did not pan cursor into view: ${JSON.stringify(realPanState)}`,
    );

    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await until(
      "window.bcwebmux.state.panActive === false && window.bcwebmux.state.panOffsetPx === 0",
      "PAN mode did not deactivate when layout viewport restored",
    );
    assert.equal(await evaluate("window.bcwebmux.state.rows"), baseline.rows);
    assert.equal(await evaluate("document.querySelector('#screen').height"), baseline.canvasHeight);
    await evaluate(
      `window.bcwebmux.write("printf 'REAL_PAN_WINCH=%s\\\\n' \\"$WINCH_COUNT\\"\\n")`,
    );
    await until(
      "window.bcwebmux.sessionText().includes('REAL_PAN_WINCH=')",
      "shell did not report REAL_PAN_WINCH",
    );
    const realPanWinchReport = await evaluate("window.bcwebmux.sessionText()");
    assert.ok(
      realPanWinchReport.includes("REAL_PAN_WINCH=0"),
      `[${backend}] expected REAL_PAN_WINCH=0 in PAN mode, got:\n${realPanWinchReport}`,
    );

    // 6. Switch to RESIZE mode via Settings -> TEXT & INPUT and verify WINCH occurs
    await evaluate(`(() => {
      document.querySelector("#settings-button").click();
      document.querySelector("#settings-tab-font").click();
      const resizeRadio = document.querySelector('input[name="keyboardViewportMode"][value="resize"]');
      resizeRadio.checked = true;
      resizeRadio.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector("#settings-close").click();
    })()`);
    assert.equal(await evaluate("window.bcwebmux.state.keyboardViewportMode"), "resize");
    assert.equal(
      await evaluate(
        "JSON.parse(localStorage.getItem('bcwebmux.settings.v1')).keyboardViewportMode",
      ),
      "resize",
    );

    await evaluate("window.bcwebmux.setKeyboardOcclusion({ height: 320 })");
    await until(
      `window.bcwebmux.state.rows < ${baseline.rows - 5}`,
      "RESIZE mode did not shrink terminal rows when keyboard opened",
    );
    assert.equal(await evaluate("window.bcwebmux.state.panActive"), false);

    await evaluate(`window.bcwebmux.write("printf 'RESIZE_WINCH=%s\\\\n' \\"$WINCH_COUNT\\"\\n")`);
    await until(
      "window.bcwebmux.sessionText().includes('RESIZE_WINCH=')",
      "shell did not report RESIZE_WINCH",
    );
    const winchReportResize = await evaluate("window.bcwebmux.sessionText()");
    const match = winchReportResize.match(/RESIZE_WINCH=(\d+)/);
    assert.ok(
      match && Number(match[1]) >= 1,
      `[${backend}] expected SIGWINCH >= 1 in RESIZE mode, got:\n${winchReportResize}`,
    );

    // Dismissing keyboard in RESIZE mode restores baseline rows
    await evaluate("window.bcwebmux.setKeyboardOcclusion(null)");
    await until(
      `window.bcwebmux.state.rows === ${baseline.rows}`,
      "RESIZE mode did not restore rows after keyboard dismissed",
    );

    // 6b. Real layout-viewport shrink in RESIZE mode
    await evaluate(`window.bcwebmux.write("WINCH_COUNT=0\\n")`);
    await evaluate("document.querySelector('#input').focus()");
    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 524,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await until(
      `window.bcwebmux.state.rows < ${baseline.rows - 5}`,
      "RESIZE mode did not shrink rows on real layout-viewport shrink",
    );
    assert.equal(await evaluate("window.bcwebmux.state.panActive"), false);
    const realResizeChromeBottom = await evaluate(
      "document.querySelector('#terminal-chrome').getBoundingClientRect().bottom",
    );
    assert.ok(
      Math.abs(realResizeChromeBottom - 524) <= 1,
      `real shrink shifted chrome bottom in RESIZE mode: ${realResizeChromeBottom}`,
    );

    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await until(
      `window.bcwebmux.state.rows === ${baseline.rows}`,
      "RESIZE mode did not restore rows when layout viewport restored",
    );
    await evaluate(
      `window.bcwebmux.write("printf 'REAL_RESIZE_WINCH=%s\\\\n' \\"$WINCH_COUNT\\"\\n")`,
    );
    await until(
      "window.bcwebmux.sessionText().includes('REAL_RESIZE_WINCH=')",
      "shell did not report REAL_RESIZE_WINCH",
    );
    const realResizeWinchReport = await evaluate("window.bcwebmux.sessionText()");
    const realResizeMatch = realResizeWinchReport.match(/REAL_RESIZE_WINCH=(\d+)/);
    assert.ok(
      realResizeMatch && Number(realResizeMatch[1]) >= 1,
      `[${backend}] expected REAL_RESIZE_WINCH >= 1 on real shrink, got:\n${realResizeWinchReport}`,
    );

    // 7. Desktop regression check: vertical window resize still resizes terminal in PAN mode
    await evaluate(`(() => {
      document.querySelector("#settings-button").click();
      document.querySelector("#settings-tab-font").click();
      const panRadio = document.querySelector('input[name="keyboardViewportMode"][value="pan"]');
      panRadio.checked = true;
      panRadio.dispatchEvent(new Event("change", { bubbles: true }));
      document.querySelector("#settings-close").click();
    })()`);
    assert.equal(await evaluate("window.bcwebmux.state.keyboardViewportMode"), "pan");
    await page.call("Emulation.setTouchEmulationEnabled", { enabled: false });
    await page.call("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "hover", value: "hover" },
        { name: "pointer", value: "fine" },
      ],
    });
    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await evaluate("document.querySelector('#input').focus()");
    await until(
      "window.bcwebmux.state.softkeysVisible === false && window.bcwebmux.state.panActive === false",
      "desktop baseline did not settle before vertical resize",
    );
    await evaluate(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    const desktopBaselineRows = await evaluate("window.bcwebmux.state.rows");
    assert.ok(
      desktopBaselineRows >= baseline.rows,
      `expected desktop baseline rows >= ${baseline.rows}, got ${desktopBaselineRows}`,
    );
    await page.call("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 524,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await until(
      `window.bcwebmux.state.rows < ${desktopBaselineRows - 5}`,
      "desktop vertical resize failed to shrink terminal rows in PAN mode",
    );
    assert.equal(await evaluate("window.bcwebmux.state.panActive"), false);

    console.log(`mobile-keyboard-e2e [${backend}]: ok`);
  } catch (error) {
    if (page) {
      const diag = await evaluate(`({
        title: document.title,
        connected: window.bcwebmux?.connected,
        state: window.bcwebmux?.state,
        clientError: document.querySelector('#client-error-message')?.textContent,
        progressVal: document.querySelector('#terminal-progress')?.getAttribute('aria-valuenow'),
        progressHidden: document.querySelector('#terminal-progress')?.hidden,
      })`).catch(() => null);
      console.error(`[${backend}] failure diagnostic:`, JSON.stringify(diag, null, 2));
    }
    throw error;
  } finally {
    await page?.close();
    await terminateProcess(chromium);
    await terminateProcess(server);
    await daemon?.stop();
    await rm(profile, { recursive: true, force: true });
  }
}
