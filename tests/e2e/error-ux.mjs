// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Cdp, freePort, terminateProcess, waitFor } from "../support/index.mjs";
import { startDaemon } from "../support/daemon.mjs";
import { resolveServerPath, resolveWebRoot } from "../support/paths.mjs";

const serverPath = resolveServerPath(process.argv[2]);
const webRoot = resolveWebRoot(process.argv[3]);
const serverPort = await freePort();
const debugPort = await freePort();
const base = `http://127.0.0.1:${serverPort}`;
const profile = await mkdtemp(path.join(os.tmpdir(), "bcwebmux-error-ux-e2e-"));
let server;
let daemon;
let serverLog = "";
let chromium;
let browserCdp;
let pageCdp;

async function evaluate(page, expression) {
  const response = await page.call("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails) {
    throw new Error(
      response.exceptionDetails.exception?.description ||
        response.exceptionDetails.text ||
        "evaluation failed",
    );
  }
  return response.result.value;
}

async function openFreshPage(query, { blockUrls = [], localStorageSeed = null } = {}) {
  const { browserContextId } = await browserCdp.call("Target.createBrowserContext");
  const { targetId } = await browserCdp.call("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const target = await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
      if (!response?.ok) return null;
      return (await response.json()).find(
        (item) => item.id === targetId && item.webSocketDebuggerUrl,
      );
    },
    10000,
    "browser target unavailable",
  );
  const page = await Cdp.connect(target.webSocketDebuggerUrl);
  await page.call("Runtime.enable");
  await page.call("Page.enable");
  await page.call("Network.enable");
  if (localStorageSeed) {
    await page.call("Page.addScriptToEvaluateOnNewDocument", {
      source: `for (const [k, v] of Object.entries(${JSON.stringify(localStorageSeed)})) localStorage.setItem(k, v);`,
    });
  }
  if (blockUrls.length) {
    await page.call("Network.setBlockedURLs", { urls: blockUrls });
  }
  await page.call("Page.navigate", { url: `${base}/${query}` });
  await waitFor(
    () => evaluate(page, "window.bcwebmux?.connected === true"),
    15000,
    "bcwebmux did not connect",
  );
  return page;
}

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
    async () => (await fetch(`${base}/api/server`).catch(() => null))?.ok,
    10000,
    () => `server failed to start\n${serverLog}`,
  );

  chromium = spawn(
    process.env.CHROMIUM || "chromium",
    [
      "--headless=new",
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
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let chromiumLog = "";
  chromium.stderr.on("data", (data) => {
    chromiumLog += data;
  });

  const version = await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`).catch(() => null);
      return response?.ok ? response.json() : null;
    },
    15000,
    () => `Chromium failed to start\n${chromiumLog}`,
  );
  browserCdp = await Cdp.connect(version.webSocketDebuggerUrl);

  // 1. Layout sync transient failure shows #client-condition without DISMISS, clears on recovery.
  // 5. Uncaught ErrorEvent stacks above #client-condition without disturbing it.
  {
    pageCdp = await openFreshPage("?session-test=1", {
      blockUrls: ["*/api/session-layout*"],
    });
    const layoutCondition = await waitFor(
      () =>
        evaluate(
          pageCdp,
          `(() => {
            const panel = document.querySelector("#client-condition");
            const label = document.querySelector("#client-condition-label");
            const errorPanel = document.querySelector("#client-error");
            if (!panel || panel.hidden) return null;
            return {
              label: label?.textContent || "",
              hasButton: panel.querySelector("button") !== null,
              errorHidden: errorPanel?.hidden === true,
              severity: panel.dataset.severity || "",
            };
          })()`,
        ),
      10000,
      "layout sync condition banner did not appear",
    );
    assert.match(layoutCondition.label, /Session list/i);
    assert.equal(layoutCondition.hasButton, false);
    assert.equal(layoutCondition.errorHidden, true);

    const fatalCheck = await evaluate(
      pageCdp,
      `(() => {
        const errorPanel = document.querySelector("#client-error");
        const errorMessage = document.querySelector("#client-error-message");
        const conditionPanel = document.querySelector("#client-condition");
        const dismiss = document.querySelector("#client-error-dismiss");
        const status = document.querySelector("#status");
        const previousStatus = status.outerHTML;
        const marker = "FATAL_OVERLAP_TEST";
        const error = new Error(marker);
        window.dispatchEvent(new ErrorEvent("error", { error, message: marker }));
        const style = getComputedStyle(errorPanel);
        const rect = errorPanel.getBoundingClientRect();
        const result = {
          errorHidden: errorPanel.hidden,
          conditionHidden: conditionPanel.hidden,
          includesMarker: errorMessage.textContent.includes(marker),
          statusUnchanged: status.outerHTML === previousStatus,
          visible: style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
          errorZ: Number(style.zIndex),
          conditionZ: Number(getComputedStyle(conditionPanel).zIndex),
        };
        dismiss.click();
        const afterDismissErrorHidden = errorPanel.hidden;
        const afterDismissConditionHidden = conditionPanel.hidden;
        window.dispatchEvent(new ErrorEvent("error", { error, message: marker }));
        const dedupedHidden = errorPanel.hidden;
        window.dispatchEvent(new ErrorEvent("error", { error: new Error(marker), message: marker }));
        const distinctVisible = !errorPanel.hidden;
        dismiss.click();
        return {
          ...result,
          afterDismissErrorHidden,
          afterDismissConditionHidden,
          dedupedHidden,
          distinctVisible,
        };
      })()`,
    );
    assert.equal(fatalCheck.errorHidden, false);
    assert.equal(fatalCheck.conditionHidden, false);
    assert.equal(fatalCheck.includesMarker, true);
    assert.equal(fatalCheck.statusUnchanged, true);
    assert.equal(fatalCheck.visible, true);
    assert.ok(fatalCheck.errorZ > fatalCheck.conditionZ);
    assert.equal(fatalCheck.afterDismissErrorHidden, true);
    assert.equal(fatalCheck.afterDismissConditionHidden, false);
    assert.equal(fatalCheck.dedupedHidden, true);
    assert.equal(fatalCheck.distinctVisible, true);

    await pageCdp.call("Network.setBlockedURLs", { urls: [] });
    await waitFor(
      () =>
        evaluate(
          pageCdp,
          `document.querySelector("#client-condition").hidden === true && document.querySelector("#client-error").hidden === true`,
        ),
      10000,
      "layout sync condition banner did not clear after recovery",
    );

    // 3. Rapid session switch / superseded switch shows neither #client-error nor #client-condition.
    const switchResult = await evaluate(
      pageCdp,
      `(async () => {
        const b = await window.bcwebmux.createSession({ profile: "shell" });
        const c = await window.bcwebmux.createSession({ profile: "shell" });
        await Promise.allSettled([
          window.bcwebmux.switchSession(b.id),
          window.bcwebmux.switchSession(c.id),
          window.bcwebmux.switchSession(b.id),
        ]);
        return {
          active: window.bcwebmux.activeSessionId,
          errorHidden: document.querySelector("#client-error").hidden,
          conditionHidden: document.querySelector("#client-condition").hidden,
        };
      })()`,
    );
    assert.equal(switchResult.errorHidden, true);
    assert.equal(switchResult.conditionHidden, true);

    const exceptions = pageCdp.events.filter((event) => event.method === "Runtime.exceptionThrown");
    assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
    pageCdp.close();
    pageCdp = null;
  }

  // 2. WebGL context loss shows #client-condition even with perfMode === "off",
  // 4. Settings renderer error shows inline in #font-settings-status and clears on close,
  //    and restoring context automatically clears #client-condition.
  {
    pageCdp = await openFreshPage("?backend=webgl2", {
      localStorageSeed: {
        "bcwebmux.settings.v1": JSON.stringify({ perfMode: "off", renderer: "canvas" }),
      },
    });
    await evaluate(
      pageCdp,
      `(() => {
        const canvas = document.querySelector("#screen");
        const gl = canvas.getContext("webgl2");
        if (!gl) throw new Error("webgl2 context unavailable");
        const ext = gl.getExtension("WEBGL_lose_context");
        if (!ext) throw new Error("WEBGL_lose_context extension unavailable");
        window.__loseContext = ext;
        ext.loseContext();
      })()`,
    );
    const lost = await waitFor(
      () =>
        evaluate(
          pageCdp,
          `(() => {
            const panel = document.querySelector("#client-condition");
            const label = document.querySelector("#client-condition-label");
            if (panel.hidden) return null;
            return {
              label: label.textContent,
              message: document.querySelector("#client-condition-message").textContent,
              severity: panel.dataset.severity,
              errorHidden: document.querySelector("#client-error").hidden,
              perfMode: document.querySelector("#perf").dataset.mode,
            };
          })()`,
        ),
      10000,
      "graphics condition did not appear on WebGL context loss",
    );
    assert.match(lost.label, /Graphics/i);
    assert.equal(lost.errorHidden, true);
    assert.equal(lost.perfMode, "off");

    const settingsError = await evaluate(
      pageCdp,
      `(async () => {
        document.querySelector("#settings-button").click();
        document.querySelector("#settings-tab-font").click();
        const select = document.querySelector('#font-settings-form select[name="renderer"]');
        select.value = "kb-stb";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = document.querySelector("#font-settings-status");
        const shown = {
          text: status.textContent.trim(),
          tone: status.dataset.tone || "",
          errorHidden: document.querySelector("#client-error").hidden,
        };
        const dialog = document.querySelector("#settings-dialog");
        const closed = new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
        document.querySelector("#settings-close").click();
        await closed;
        return {
          ...shown,
          afterCloseText: status.textContent.trim(),
          afterCloseTone: status.dataset.tone || "",
        };
      })()`,
    );
    assert.ok(
      settingsError.text.length > 0,
      `expected inline renderer error: ${JSON.stringify(settingsError)}`,
    );
    assert.equal(settingsError.tone, "error");
    assert.equal(settingsError.errorHidden, true);
    assert.equal(settingsError.afterCloseText, "");
    assert.equal(settingsError.afterCloseTone, "");

    await evaluate(pageCdp, `window.__loseContext.restoreContext()`);
    await waitFor(
      () =>
        evaluate(
          pageCdp,
          `document.querySelector("#client-condition").hidden === true && document.querySelector("#client-error").hidden === true`,
        ),
      10000,
      "graphics condition did not clear after WebGL context restore",
    );

    const exceptions = pageCdp.events.filter((event) => event.method === "Runtime.exceptionThrown");
    assert.deepEqual(exceptions, [], JSON.stringify(exceptions));
    pageCdp.close();
    pageCdp = null;
  }

  console.log("error-ux E2E tests passed");
} finally {
  pageCdp?.close();
  browserCdp?.close();
  await terminateProcess(chromium);
  await terminateProcess(server);
  await terminateProcess(daemon);
  await rm(profile, { recursive: true, force: true });
}
