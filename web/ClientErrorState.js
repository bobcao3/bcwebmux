// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cheng Cao

export const CONDITION_ORDER = Object.freeze([
  "renderer",
  "transport",
  "attachment",
  "input",
  "layout-sync",
  "session-action",
]);

const CONDITION_RANK = new Map(CONDITION_ORDER.map((key, index) => [key, index]));

function conditionRank(key) {
  return CONDITION_RANK.get(key) ?? CONDITION_ORDER.length;
}

export function isSuppressedControlError(error) {
  return error?.canceled === true || error?.status === 401 || error?.code === "unauthenticated";
}

export function isNetworkError(error) {
  return (error?.name === "SessionApiError" && error?.status === 0) || error instanceof TypeError;
}

export class ClientErrorState {
  #conditions = new Map();

  set(key, { label, message, severity = "error", suppressWhenOffline = false } = {}) {
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) return this.clear(key);
    const next = Object.freeze({
      key,
      label: typeof label === "string" ? label : String(label ?? ""),
      message: text,
      severity: severity === "warning" ? "warning" : "error",
      suppressWhenOffline: Boolean(suppressWhenOffline),
    });
    const current = this.#conditions.get(key);
    if (
      current &&
      current.label === next.label &&
      current.message === next.message &&
      current.severity === next.severity &&
      current.suppressWhenOffline === next.suppressWhenOffline
    ) {
      return false;
    }
    this.#conditions.set(key, next);
    return true;
  }

  clear(key) {
    return this.#conditions.delete(key);
  }

  has(key) {
    return this.#conditions.has(key);
  }

  visible({ transportConnected = true } = {}) {
    return [...this.#conditions.values()]
      .filter((entry) => !(entry.suppressWhenOffline && !transportConnected))
      .sort((a, b) => conditionRank(a.key) - conditionRank(b.key));
  }

  summary(context) {
    const items = this.visible(context);
    if (items.length === 0) return null;
    return {
      primary: items[0],
      count: items.length,
      items,
      severity: items.some((item) => item.severity === "error") ? "error" : "warning",
    };
  }
}
