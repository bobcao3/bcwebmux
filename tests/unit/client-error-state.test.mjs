// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import {
  CONDITION_ORDER,
  ClientErrorState,
  isNetworkError,
  isSuppressedControlError,
} from "../../web/ClientErrorState.js";
import { SessionApiError } from "../../web/SessionApi.js";
import { SessionLayoutSync } from "../../web/SessionLayoutSync.js";
import { handleInputStatus } from "../../web/SessionWire.js";
import { SessionController } from "../../web/SessionController.js";

// Priority ordering, idempotent updates, clear semantics, and summary severity.
{
  const state = new ClientErrorState();
  assert.deepEqual(CONDITION_ORDER, [
    "renderer",
    "transport",
    "attachment",
    "input",
    "layout-sync",
    "session-action",
  ]);
  assert.equal(state.summary(), null);
  assert.equal(state.has("renderer"), false);

  assert.equal(
    state.set("custom-b", { label: "Custom B", message: "second unknown", severity: "warning" }),
    true,
  );
  assert.equal(
    state.set("layout-sync", {
      label: "Session list",
      message: "layout failed",
      severity: "warning",
      suppressWhenOffline: true,
    }),
    true,
  );
  assert.equal(
    state.set("renderer", { label: "Graphics", message: "context lost", severity: "warning" }),
    true,
  );
  assert.equal(
    state.set("custom-a", { label: "Custom A", message: "first unknown", severity: "warning" }),
    true,
  );
  assert.equal(
    state.set("session-action", { label: "Session", message: "rename failed", severity: "error" }),
    true,
  );
  assert.equal(
    state.set("renderer", { label: "Graphics", message: "context lost", severity: "warning" }),
    false,
    "setting identical values does not report a state change",
  );

  const summary = state.summary({ transportConnected: true });
  assert.equal(summary.count, 5);
  assert.equal(summary.primary.key, "renderer");
  assert.equal(summary.severity, "error");
  assert.deepEqual(
    summary.items.map((item) => item.key),
    ["renderer", "layout-sync", "session-action", "custom-b", "custom-a"],
  );

  assert.equal(state.set("session-action", { label: "Session", message: "   " }), true);
  assert.equal(state.has("session-action"), false);
  assert.equal(state.clear("session-action"), false);
  assert.equal(state.summary().severity, "warning");
  assert.equal(state.clear("renderer"), true);
  assert.equal(state.has("renderer"), false);
}

// Offline suppression hides transient errors when disconnected without dropping them.
{
  const state = new ClientErrorState();
  state.set("layout-sync", {
    label: "Session list",
    message: "sync offline",
    severity: "warning",
    suppressWhenOffline: true,
  });
  state.set("session-action", {
    label: "Session",
    message: "network down",
    severity: "error",
    suppressWhenOffline: true,
  });
  assert.equal(state.summary({ transportConnected: false }), null);
  assert.equal(state.has("layout-sync"), true);
  assert.equal(state.has("session-action"), true);

  state.set("renderer", { label: "Graphics", message: "lost", severity: "warning" });
  const offline = state.summary({ transportConnected: false });
  assert.equal(offline.count, 1);
  assert.equal(offline.primary.key, "renderer");
  assert.equal(offline.severity, "warning", "suppressed errors do not escalate visible warnings");

  const online = state.summary({ transportConnected: true });
  assert.equal(online.count, 3);
  assert.equal(online.severity, "error");
}

// Error classification helpers.
{
  assert.equal(
    isSuppressedControlError(Object.assign(new Error("canceled"), { canceled: true })),
    true,
  );
  assert.equal(isSuppressedControlError(new SessionApiError("expired", { status: 401 })), true);
  assert.equal(isSuppressedControlError({ code: "unauthenticated" }), true);
  assert.equal(isSuppressedControlError(new SessionApiError("forbidden", { status: 403 })), false);
  assert.equal(isSuppressedControlError(new Error("boom")), false);
  assert.equal(isSuppressedControlError(null), false);

  assert.equal(isNetworkError(new SessionApiError("offline", { status: 0 })), true);
  assert.equal(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isNetworkError(new SessionApiError("server error", { status: 500 })), false);
  assert.equal(isNetworkError(new Error("other")), false);
}

// Input status protocol errors carry kind="input".
{
  const record = { controller: true };
  const emitted = [];
  handleInputStatus(record, 2, (error) => emitted.push(error));
  assert.equal(record.controller, false);
  assert.equal(emitted.length, 0);

  handleInputStatus(record, 4, (error) => emitted.push(error));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, "input");
}

// SessionLayoutSync suppresses duplicate watch errors and recovers even when version is unchanged.
{
  let calls = 0;
  let shouldFail = false;
  const errors = [];
  let recoveries = 0;
  const payload = { epoch: "e1", revision: 1, layout: ["a"] };
  const api = {
    async layout() {
      calls++;
      if (shouldFail) throw new SessionApiError("offline", { status: 0 });
      return payload;
    },
    async updateLayout() {
      return payload;
    },
  };
  const sync = new SessionLayoutSync(api, {
    seed: [],
    onChange: () => {},
    onError: (error) => errors.push(error),
    onRecover: () => {
      recoveries++;
    },
  });
  await sync.refresh();
  assert.equal(errors.length, 0);
  assert.equal(recoveries, 0);

  shouldFail = true;
  await sync.refresh();
  assert.equal(errors.length, 1);
  assert.equal(recoveries, 0);

  shouldFail = false;
  await sync.refresh();
  assert.equal(errors.length, 1);
  assert.equal(recoveries, 1);
  assert.ok(calls >= 3);

  shouldFail = true;
  await sync.refresh();
  assert.equal(errors.length, 2);
  sync.dispose();
}

// SessionLayoutSync recovers promptly via snapshot poll instead of waiting for a long-poll.
{
  const seenAfter = [];
  let failNext = false;
  let recovered;
  const recoveredPromise = new Promise((resolve) => {
    recovered = resolve;
  });
  const api = {
    async layout(after, signal) {
      seenAfter.push(after);
      if (failNext) {
        failNext = false;
        throw new Error("transient network error");
      }
      if (after === null) return { epoch: "e1", revision: 1, layout: ["a"] };
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };
  const sync = new SessionLayoutSync(api, {
    seed: [],
    retryDelayMs: 10,
    onChange: () => {},
    onError: () => {},
    onRecover: () => recovered(),
  });
  sync.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // #watch() is now parked in a long-poll with after={epoch:"e1",revision:1}; a failed refresh
  // must schedule a non-blocking snapshot recovery (after=null) instead of waiting on the long-poll.
  failNext = true;
  await sync.refresh();
  await recoveredPromise;
  assert.equal(seenAfter.at(-1), null);
  sync.dispose();
}

// SessionController tags canceled operations and clears metadata.error when live.
{
  let coreErrorListener = null;
  const fakeCore = {
    disposed: false,
    onError(fn) {
      coreErrorListener = fn;
      return { dispose() {} };
    },
    dispose() {
      this.disposed = true;
    },
  };
  const fakeTerminal = {
    core: fakeCore,
    state: {},
    cols: 80,
    rows: 24,
    attachCore() {},
    commitComposition() {},
    suspendFocus() {},
    resumeFocus() {},
    async createCore() {
      return {
        disposed: false,
        onError() {
          return { dispose() {} };
        },
        dispose() {
          this.disposed = true;
        },
      };
    },
  };
  const metaA = { id: "a", generation: "g1", state: "running", name: "A" };
  const metaB = { id: "b", generation: "g2", state: "running", name: "B" };
  const api = {
    async info() {
      return { protocol: "bcw.sessions.v2", serverInstance: "srv", principal: "bob" };
    },
    async list() {
      return { revision: 1, sessions: [metaA, metaB] };
    },
  };
  let attachmentChanged;
  let attachCalls = 0;
  let activeRecord = null;
  let enteredSecondAttach;
  const secondAttachStarted = new Promise((resolve) => {
    enteredSecondAttach = resolve;
  });
  const transport = {
    state: { connected: true, serverInstance: "srv" },
    onStatus() {
      return { dispose() {} };
    },
    onError() {
      return { dispose() {} };
    },
    onAttachmentChanged(fn) {
      attachmentChanged = fn;
      return { dispose() {} };
    },
    onSessionChanged() {
      return { dispose() {} };
    },
    activate() {},
    async connect() {},
    async attach(metadata, core, options) {
      attachCalls++;
      if (attachCalls === 1) {
        activeRecord = {
          metadata,
          core,
          active: true,
          live: true,
          controller: true,
          eventSeq: 1n,
          outputOffset: 0n,
          generation: metadata.generation,
        };
        return activeRecord;
      }
      enteredSecondAttach();
      return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), {
          once: true,
        });
      });
    },
    setActive() {},
    detach() {},
  };
  const controller = new SessionController({
    terminal: fakeTerminal,
    api,
    transport,
    storage: null,
  });
  const reported = [];
  controller.onError((error) => reported.push(error));
  await controller.start();

  coreErrorListener(new Error("transient core fault"));
  assert.equal(controller.activeSession.error, "transient core fault");
  assert.equal(reported[0].kind, "attachment");

  attachmentChanged();
  assert.equal(controller.activeSession.error, null);

  const pending = controller.switchTo("b");
  await secondAttachStarted;
  controller.dispose();
  await assert.rejects(pending, (error) => error.canceled === true);
}

console.log("client-error-state unit tests passed");
