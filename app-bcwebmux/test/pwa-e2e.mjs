// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { webTestDaemon } from "./test-daemon.mjs";
import { Cdp, freePort, terminateProcess, waitFor } from "./test-support.mjs";

const [serverPath, webRoot] = process.argv.slice(2);
if (!serverPath) {
  console.error("usage: node test/pwa-e2e.mjs ./zig-out/bin/bcwebmux-server [./zig-out/web]");
  process.exit(2);
}

const webRootArgs = webRoot ? ["--web-root", webRoot] : [];
const directory = await mkdtemp(path.join(os.tmpdir(), "bcwebmux-pwa-e2e-"));
const authEnv = { ...process.env, XDG_STATE_HOME: path.join(directory, "state") };
const authFile = path.join(directory, "auth.json");
const account = "bob@bcwebmux";

let daemon;
let enrolling;
let authServer;
let upstreamServer;
let proxyServer;
let authBrowser;
let proxyBrowser;
let log = "";

function captureLogs(child, prefix) {
  child.stdout?.on("data", (chunk) => {
    log += `[${prefix}] ${chunk}`;
  });
  child.stderr?.on("data", (chunk) => {
    log += `[${prefix}] ${chunk}`;
  });
}

function base32Decode(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const character of secret.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error(`bad base32 character ${character}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function totp(secret, unix = Math.floor(Date.now() / 1000)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(unix / 30)));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const value =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(value % 1_000_000).padStart(6, "0");
}

async function enrolTOTP(port) {
  enrolling = spawn(
    serverPath,
    [
      "auth",
      "totp",
      "--config",
      "/dev/null",
      "--listen",
      `127.0.0.1:${port}`,
      "--auth-file",
      authFile,
      "--account",
      account,
      "--no-qr",
      "--rotate",
    ],
    { stdio: ["pipe", "pipe", "pipe"], env: authEnv },
  );
  captureLogs(enrolling, "totp");
  const exited = new Promise((resolve) => enrolling.once("exit", (code) => resolve(code)));
  const secret = await waitFor(
    () => log.match(/secret\s+([A-Z2-7]{16,})/)?.[1],
    15000,
    () => `no secret was printed\n${log}`,
  );
  enrolling.stdin.write(`${totp(secret)}\n`);
  const code = await exited;
  assert.equal(code, 0, `enrollment exited with ${code}\n${log}`);
  return secret;
}

async function launchBrowser(profileDir, label) {
  const debugPort = await freePort();
  const child = spawn(
    process.env.CHROMIUM || "chromium",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  child.detachedGroup = true;
  captureLogs(child, label);
  const target = await waitFor(
    async () => {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`).catch(() => null);
      return response?.ok && (await response.json()).find((candidate) => candidate.type === "page");
    },
    15000,
    () => `${label}: Chromium did not expose a page\n${log}`,
  );
  const page = await Cdp.connect(target.webSocketDebuggerUrl);
  await page.call("Runtime.enable");
  await page.call("Page.enable");
  await page.call("Network.enable");

  async function evaluate(expression, userGesture = false) {
    const response = await page.call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture,
    });
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ||
          JSON.stringify(response.exceptionDetails),
      );
    }
    return response.result.value;
  }

  async function until(expression, message, timeout = 20000) {
    return waitFor(
      () => evaluate(expression),
      timeout,
      () => `${message}\n${log}`,
    );
  }

  async function close() {
    await page.close().catch(() => {});
    await terminateProcess(child);
  }

  return { page, evaluate, until, close };
}

async function assertInstallable(page, origin, { checkFields = false } = {}) {
  const expectedUrl = `${origin}/manifest.webmanifest`;
  const manifest = await page.call("Page.getAppManifest");
  assert.equal(
    manifest.url,
    expectedUrl,
    `expected manifest URL ${expectedUrl}, got ${JSON.stringify(manifest)}`,
  );
  assert.deepEqual(
    manifest.errors,
    [],
    `manifest reported errors: ${JSON.stringify(manifest.errors)}`,
  );
  if (checkFields) {
    assert.equal(manifest.manifest?.startUrl, `${origin}/`);
    assert.equal(manifest.manifest?.scope, `${origin}/`);
    assert.equal(manifest.manifest?.name, "bcwebmux");
  }
  const { installabilityErrors } = await page.call("Page.getInstallabilityErrors");
  assert.deepEqual(
    installabilityErrors,
    [],
    `unexpected installability errors: ${JSON.stringify(installabilityErrors)}`,
  );
}

async function waitForActiveServiceWorker(browser, origin) {
  const expectedScript = `${origin}/sw.js`;
  const expectedScope = `${origin}/`;
  return waitFor(
    async () => {
      const registrations = await browser.evaluate(`(async () => {
        const list = await navigator.serviceWorker.getRegistrations();
        return list.map((reg) => ({
          scope: reg.scope,
          activeScript: reg.active?.scriptURL ?? null,
          activeState: reg.active?.state ?? null,
        }));
      })()`);
      return registrations.find(
        (entry) =>
          entry.scope === expectedScope &&
          entry.activeScript === expectedScript &&
          entry.activeState === "activated",
      );
    },
    20000,
    () => `service worker ${expectedScript} did not activate\n${log}`,
  );
}

async function startCookieProxy(upstreamPort, proxyPort) {
  const server = http.createServer((req, res) => {
    const cookies = (req.headers.cookie ?? "").split(";").map((part) => part.trim());
    const authenticated = cookies.includes("proxy_auth=ok");

    if (req.url === "/proxy-login") {
      res.writeHead(302, {
        "Set-Cookie": "proxy_auth=ok; Path=/; HttpOnly; SameSite=Lax",
        Location: "/",
        "Content-Type": "text/html; charset=utf-8",
      });
      res.end("<!doctype html><title>proxy login</title><p>Redirecting…</p>");
      return;
    }

    if (!authenticated) {
      res.writeHead(302, {
        Location: "/proxy-login",
        "Content-Type": "text/html; charset=utf-8",
      });
      res.end("<!doctype html><title>login required</title><p>Sign in required.</p>");
      return;
    }

    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: `localhost:${proxyPort}` },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstreamReq);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(proxyPort, "127.0.0.1", resolve);
  });
  return server;
}

try {
  daemon = webTestDaemon(serverPath, directory, "/bin/sh");
  await daemon.start();

  const authPort = await freePort();
  const origin = `http://localhost:${authPort}`;
  const secret = await enrolTOTP(authPort);

  authServer = spawn(
    serverPath,
    [
      "--config",
      "/dev/null",
      "--auth-file",
      authFile,
      "--listen",
      `127.0.0.1:${authPort}`,
      "--listen",
      `[::1]:${authPort}`,
      "--origin",
      origin,
      "--session-socket",
      daemon.socket,
      ...webRootArgs,
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true, env: daemon.env },
  );
  authServer.detachedGroup = true;
  captureLogs(authServer, "auth-server");
  await waitFor(
    async () => (await fetch(`${origin}/auth/session`).catch(() => null))?.ok,
    15000,
    () => `authenticated server did not start\n${log}`,
  );

  for (const guardedPath of ["/", "/client.js"]) {
    const response = await fetch(`${origin}${guardedPath}`, { redirect: "manual" });
    assert.equal(response.status, 302, `unauthenticated GET ${guardedPath} must redirect`);
    assert.equal(response.headers.get("location"), "/login");
  }
  for (const guardedApi of ["/api/server", "/ws"]) {
    const response = await fetch(`${origin}${guardedApi}`, { redirect: "manual" });
    assert.equal(response.status, 401, `unauthenticated GET ${guardedApi} must return 401`);
  }

  const publicAssets = [
    ["/manifest.webmanifest", /^application\/manifest\+json\b/],
    ["/sw.js", /^text\/javascript\b/],
    ["/icons/bcwebmux.svg", /^image\/svg\+xml\b/],
    ["/icons/bcwebmux-180.png", /^image\/png\b/],
    ["/icons/bcwebmux-192.png", /^image\/png\b/],
    ["/icons/bcwebmux-512.png", /^image\/png\b/],
  ];
  for (const [assetPath, expectedType] of publicAssets) {
    const response = await fetch(`${origin}${assetPath}`, { redirect: "manual" });
    assert.equal(response.status, 200, `unauthenticated GET ${assetPath} must return 200`);
    assert.match(
      response.headers.get("content-type") ?? "",
      expectedType,
      `unexpected content-type for ${assetPath}`,
    );
  }

  authBrowser = await launchBrowser(path.join(directory, "profile-auth"), "chromium-auth");
  await authBrowser.page.call("Page.navigate", { url: `${origin}/` });
  await authBrowser.until(
    `location.pathname === "/login" && document.readyState === "complete" && globalThis.bcwebmuxAuth?.state.ready === true`,
    "unauthenticated navigation did not settle on /login",
  );
  await assertInstallable(authBrowser.page, origin);

  await authBrowser.evaluate(
    `document.querySelector("#auth-code").value = ${JSON.stringify(totp(secret))}; document.querySelector("#auth-code-form").requestSubmit()`,
    true,
  );
  await authBrowser.until(
    `location.pathname === "/" && document.readyState === "complete"`,
    "TOTP sign-in did not land on /",
    30000,
  );
  const activeWorker = await waitForActiveServiceWorker(authBrowser, origin);
  assert.equal(activeWorker.activeScript, `${origin}/sw.js`);
  assert.equal(activeWorker.scope, `${origin}/`);
  await assertInstallable(authBrowser.page, origin, { checkFields: true });

  await authBrowser.page.call("Network.clearBrowserCookies");
  const updatedScope = await authBrowser.evaluate(`(async () => {
    const list = await navigator.serviceWorker.getRegistrations();
    const reg = list.find((entry) => entry.active?.scriptURL === ${JSON.stringify(`${origin}/sw.js`)});
    if (!reg) throw new Error("active service worker registration missing");
    await reg.update();
    return reg.scope;
  })()`);
  assert.equal(updatedScope, `${origin}/`);

  await authBrowser.page.call("Page.navigate", { url: `${origin}/` });
  await authBrowser.until(
    `location.pathname === "/login" && document.readyState === "complete"`,
    "navigation after clearing cookies did not redirect to /login",
  );

  const upstreamPort = await freePort();
  const proxyPort = await freePort();
  const proxyOrigin = `http://localhost:${proxyPort}`;

  upstreamServer = spawn(
    serverPath,
    [
      "--config",
      "/dev/null",
      "--auth=false",
      "--allow-any-origin",
      "--metadata-file",
      path.join(directory, "upstream-metadata.json"),
      "--listen",
      `127.0.0.1:${upstreamPort}`,
      "--session-socket",
      daemon.socket,
      ...webRootArgs,
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true, env: daemon.env },
  );
  upstreamServer.detachedGroup = true;
  captureLogs(upstreamServer, "upstream-server");
  await waitFor(
    async () =>
      (await fetch(`http://127.0.0.1:${upstreamPort}/manifest.webmanifest`).catch(() => null))?.ok,
    15000,
    () => `upstream server did not start\n${log}`,
  );

  proxyServer = await startCookieProxy(upstreamPort, proxyPort);
  const gatedManifest = await fetch(`${proxyOrigin}/manifest.webmanifest`, { redirect: "manual" });
  assert.equal(gatedManifest.status, 302, "cookie proxy must gate /manifest.webmanifest");
  assert.equal(gatedManifest.headers.get("location"), "/proxy-login");

  proxyBrowser = await launchBrowser(path.join(directory, "profile-proxy"), "chromium-proxy");
  await proxyBrowser.page.call("Page.navigate", { url: `${proxyOrigin}/proxy-login` });
  await proxyBrowser.until(
    `location.pathname === "/" && document.readyState === "complete"`,
    "proxy login did not redirect to /",
    30000,
  );
  await waitForActiveServiceWorker(proxyBrowser, proxyOrigin);
  await assertInstallable(proxyBrowser.page, proxyOrigin, { checkFields: true });

  console.log(
    "pwa-e2e: authenticated installability, expired-session SW update, and cookie-gated proxy installability verified",
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (proxyServer) {
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  await Promise.all([
    authBrowser?.close(),
    proxyBrowser?.close(),
    terminateProcess(enrolling),
    terminateProcess(authServer),
    terminateProcess(upstreamServer),
  ]);
  await daemon?.stop();
  await rm(directory, { recursive: true, force: true });
  if (process.exitCode) console.error(log.slice(-8192));
}
