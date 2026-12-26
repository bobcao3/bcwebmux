// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

const WEB_DIR = path.resolve(import.meta.dirname, "../../web");
const [{ sha256Fallback }, { bytesUuid, stableClientId }] = await Promise.all([
  import(pathToFileURL(path.join(WEB_DIR, "SessionCheckpoint.js")).href),
  import(pathToFileURL(path.join(WEB_DIR, "SessionWire.js")).href),
]);

// Verify the plain-HTTP SHA-256 fallback matches Node/OpenSSL SHA-256 across
// empty, padding-boundary (55/56/63/64/65), and multi-block payloads.
const lengths = [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1024, 65537];
for (const length of lengths) {
  const input = new Uint8Array(length);
  for (let i = 0; i < length; i++) input[i] = (i * 37 + 13) & 0xff;
  const got = Buffer.from(sha256Fallback(input));
  const want = createHash("sha256").update(input).digest();
  assert.ok(got.equals(want), `sha256Fallback mismatch for length ${length}`);
}

// Verify stableClientId works and persists a valid RFC 4122 v4 UUID even when
// crypto.randomUUID is unavailable (plain HTTP on non-localhost VPN origins).
const store = new Map();
const prevLocalStorage = globalThis.localStorage;
const origRandomUUID = crypto.randomUUID;
try {
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  };
  Object.defineProperty(crypto, "randomUUID", {
    value: undefined,
    configurable: true,
    writable: true,
  });

  const first = stableClientId();
  const second = stableClientId();
  assert.equal(first.byteLength, 16);
  assert.deepEqual(first, second, "stableClientId must persist across calls without randomUUID");
  const uuid = bytesUuid(first);
  assert.match(
    uuid,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    `expected valid v4 UUID, got ${uuid}`,
  );
  assert.equal(store.get("bcwebmux.client-instance"), uuid);
} finally {
  Object.defineProperty(crypto, "randomUUID", {
    value: origRandomUUID,
    configurable: true,
    writable: true,
  });
  if (prevLocalStorage === undefined) delete globalThis.localStorage;
  else globalThis.localStorage = prevLocalStorage;
}

console.log(JSON.stringify({ plainHttpCryptoFallback: "ok", sha256Cases: lengths.length }));
