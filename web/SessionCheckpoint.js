// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

import { COMPRESSED_FLAG, readUint32LE, readUint64LE } from "./protocol.js";
import { equalBytes } from "./SessionWire.js";

const MAX_CHECKPOINT_BYTES = 16 * 1024 * 1024;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

// Plain HTTP on non-localhost VPN addresses has no crypto.subtle; fall back to
// FIPS 180-4 SHA-256 so session checkpoints still verify without TLS.
export function sha256Fallback(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const bitLen = bytes.byteLength * 8;
  const paddedLen = ((bytes.byteLength + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new ArrayBuffer(32);
  const outView = new DataView(out);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function digestSha256(bytes) {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    return globalThis.crypto.subtle.digest("SHA-256", bytes);
  }
  return Promise.resolve(sha256Fallback(bytes));
}

// Release the transaction's await on retirement; a late core is still disposed.
// WebCrypto itself cannot be canceled, but its eventual result has no authority.
function cancellable(start, signals, pool, discard = () => {}) {
  return new Promise((resolve, reject) => {
    let canceled = false,
      running = false;
    const cleanup = () => {
      for (const signal of signals) signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      canceled = true;
      cleanup();
      if (!running && pool) {
        const index = pool.waiters.indexOf(run);
        if (index >= 0) pool.waiters.splice(index, 1);
      }
      resolve(null);
    };
    const complete = () => {
      cleanup();
      if (pool) {
        pool.active--;
        pool.waiters.shift()?.();
      }
    };
    const run = () => {
      if (canceled) return;
      running = true;
      if (pool) pool.active++;
      let promise;
      try {
        promise = Promise.resolve(start());
      } catch (error) {
        complete();
        reject(error);
        return;
      }
      promise.then(
        (value) => {
          // Cancellation settles the JS waiter, not this actual-job slot.
          try {
            if (canceled) discard(value);
            else resolve(value);
          } finally {
            complete();
          }
        },
        (error) => {
          if (!canceled) reject(error);
          complete();
        },
      );
    };
    if (signals.some((signal) => signal.aborted)) return abort();
    for (const signal of signals) signal.addEventListener("abort", abort, { once: true });
    if (pool && pool.active >= 2) pool.waiters.push(run);
    else run();
  });
}

function cancellationSignals(record) {
  return [record.attempt?.cancel.signal, record.restoreCancel?.signal].filter(Boolean);
}

export async function ensureShadow(terminal, records, record, onData) {
  if (!terminal || record.previousCore) return true;
  const key = record.attachmentId.toString();
  const accepted = record.accepted;
  const attempt = record.attempt;
  const transaction = record.transaction;
  const originalCore = record.core;
  const shadow = await cancellable(
    () => terminal.createCore(),
    cancellationSignals(record),
    record.restoreJobs?.core,
    (core) => core.dispose(),
  );
  if (!shadow) return false;
  if (
    !record.active ||
    attempt?.retired ||
    record.attempt !== attempt ||
    record.transaction !== transaction ||
    records.get(key) !== record ||
    record.attachmentId.toString() !== key ||
    record.accepted !== accepted ||
    record.core !== originalCore
  ) {
    shadow.dispose();
    return false;
  }
  record.previousWasHostActive = terminal.core === record.core;
  record.previousCursor = { eventSeq: record.eventSeq, outputOffset: record.outputOffset };
  record.previousCore = record.core;
  record.previousInputDisposable = record.inputDisposable;
  record.core = shadow;
  record.inputDisposable = shadow.onData(onData);
  return true;
}

export function rollbackShadow(record) {
  if (record.restoreGeneration) {
    record.generation = record.restoreGeneration;
    record.restoreGeneration = null;
  }
  if (!record.previousCore) return;
  record.inputDisposable?.dispose();
  record.core?.dispose();
  record.core = record.previousCore;
  record.inputDisposable = record.previousInputDisposable;
  record.previousCore = null;
  record.previousInputDisposable = null;
  record.previousWasHostActive = false;
  if (record.previousCursor) {
    record.eventSeq = record.previousCursor.eventSeq;
    record.outputOffset = record.previousCursor.outputOffset;
    record.previousCursor = null;
  }
}

export function clearCheckpoint(record) {
  record.checkpoint = null;
  record.checkpointHash = null;
  record.checkpointOffset = 0;
}

export function resetCheckpointTransaction(record) {
  record.restoreCancel?.abort();
  record.restoreCancel = new AbortController();
  record.transaction = (record.transaction ?? 0) + 1;
  clearCheckpoint(record);
  rollbackShadow(record);
}

export function beginCheckpoint(record, frame) {
  if (frame.payload.byteLength !== 56) throw new Error("invalid CHECKPOINT_BEGIN");
  const total = readUint32LE(frame.payload, 0);
  if (!total || total > MAX_CHECKPOINT_BYTES) throw new Error("checkpoint exceeds client limit");
  record.checkpoint = new Uint8Array(total);
  record.checkpointOffset = 0;
  record.checkpointEventSeq = readUint64LE(frame.payload, 8);
  record.checkpointOutputOffset = readUint64LE(frame.payload, 16);
  record.checkpointHash = frame.payload.slice(24, 56);
}

export function appendCheckpoint(record, frame) {
  if (!record.checkpoint || frame.payload.byteLength < 16 || frame.flags !== COMPRESSED_FLAG) {
    throw new Error("unexpected checkpoint chunk");
  }
  const offset = readUint32LE(frame.payload, 0);
  const rawLength = readUint32LE(frame.payload, 4);
  const crc = readUint32LE(frame.payload, 8);
  const wireLength = readUint32LE(frame.payload, 12);
  if (offset !== record.checkpointOffset || wireLength !== frame.payload.byteLength - 16) {
    throw new Error("checkpoint chunk gap");
  }
  if (rawLength > 256 * 1024 || offset + rawLength > record.checkpoint.byteLength) {
    throw new Error("corrupt checkpoint chunk");
  }
  try {
    record.core.decodeZstdFrame(
      frame.payload.subarray(16),
      record.checkpoint.subarray(offset, offset + rawLength),
      crc,
    );
  } catch (cause) {
    throw new Error("corrupt checkpoint chunk", { cause });
  }
  record.checkpointOffset += rawLength;
  return rawLength;
}

export async function finishCheckpoint(record, frame) {
  if (
    !record.checkpoint ||
    frame.payload.byteLength !== 32 ||
    record.checkpointOffset !== record.checkpoint.byteLength
  ) {
    throw new Error("incomplete checkpoint");
  }
  const accepted = record.accepted;
  const attempt = record.attempt;
  const transaction = record.transaction;
  const checkpoint = record.checkpoint;
  let resultDigest;
  try {
    resultDigest = await cancellable(
      () => digestSha256(checkpoint),
      cancellationSignals(record),
      record.restoreJobs?.digest,
    );
  } catch (cause) {
    const error = new Error("checkpoint digest operation failed", { cause });
    error.checkpointOperation = true;
    throw error;
  }
  if (
    !resultDigest ||
    !record.active ||
    attempt?.retired ||
    record.attempt !== attempt ||
    record.transaction !== transaction ||
    record.accepted !== accepted ||
    record.checkpoint !== checkpoint
  )
    return null;
  const digest = new Uint8Array(resultDigest);
  if (!equalBytes(digest, record.checkpointHash) || !equalBytes(digest, frame.payload)) {
    throw new Error("checkpoint hash mismatch");
  }
  const result = {
    bytes: checkpoint,
    eventSeq: record.checkpointEventSeq,
    outputOffset: record.checkpointOutputOffset,
  };
  record.checkpoint = null;
  record.checkpointHash = null;
  return result;
}
