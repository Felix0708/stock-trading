"use strict";

const fs = require("node:fs");

type TrackedOrder = { orderNo: string | number; status: string; revision?: number; updatedAt?: string; market?: string; [key: string]: unknown };
type OrderState = { revision: number; orders: Record<string, TrackedOrder>; recoveryNotifiedOrderNos?: string[] };

const PENDING_STATUSES = new Set(["ACCEPTED", "CANCEL_REQUESTED", "PARTIALLY_FILLED", "UNKNOWN"]);

/** @param {Date} value @param {string | undefined} market */
function tradingDate(value: Date, market?: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: market === "KRX" ? "Asia/Seoul" : "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(value);
  /** @param {Intl.DateTimeFormatPartTypes} type */
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

class OrderTracker {
  /** @param {string} file */
  file: string;

  constructor(file: string) {
    this.file = file;
  }

  /** @returns {OrderState} */
  snapshot(): OrderState {
    if (!fs.existsSync(this.file)) return { revision: 0, orders: {} };
    const state = JSON.parse(fs.readFileSync(this.file, "utf8"));
    if (!Number.isInteger(state.revision) || !state.orders || typeof state.orders !== "object") {
      throw new Error("주문 상태 파일 형식이 올바르지 않습니다.");
    }
    return state as OrderState;
  }

  /** @param {TrackedOrder} order */
  record(order: TrackedOrder): TrackedOrder {
    if (!order?.orderNo) throw new Error("주문번호가 필요합니다.");
    if (!order.status) throw new Error("주문상태가 필요합니다.");
    const state = this.snapshot();
    state.revision += 1;
    const orderNo = String(order.orderNo);
    let storageKey = String(order.storageKey || orderNo);
    const previous = state.orders[storageKey];
    if (previous && ["requestId", "market", "environment", "symbol"].some((field) => order[field] && previous[field] && order[field] !== previous[field])) {
      storageKey = [orderNo, order.environment || "mock", order.market || "", order.requestId || order.symbol].join(":");
    }
    const existing = state.orders[storageKey];
    if (existing?.operatorClosure && existing.status === "CLOSED" && PENDING_STATUSES.has(order.status)) {
      if (Number(order.filledQuantity || 0) > Number(existing.filledQuantity || 0)) {
        throw new Error("관리 종료 주문에 추가 체결 증거가 있습니다. 명시적 대조가 필요합니다.");
      }
      return existing; // A query started before operator closure must not reopen it.
    }
    const saved = {
      ...(state.orders[storageKey] || {}),
      ...order,
      orderNo, storageKey,
      lastFillAt: order.reconciliationEvidence ? order.evidenceFilledAt || null
        : Number(order.filledQuantity || 0) > Number(state.orders[storageKey]?.filledQuantity || 0)
          ? new Date().toISOString() : state.orders[storageKey]?.lastFillAt || order.lastFillAt,
      createdAt: state.orders[storageKey]?.createdAt || order.createdAt || state.orders[storageKey]?.resultAt || state.orders[storageKey]?.updatedAt || new Date().toISOString(),
      revision: state.revision,
      updatedAt: new Date().toISOString(),
    };
    state.orders[storageKey] = saved;
    this.write(state);
    return saved;
  }

  list() {
    return Object.values(this.snapshot().orders).sort((a, b) => Number(b.revision || 0) - Number(a.revision || 0));
  }

  pending() {
    return this.list().filter((order) => PENDING_STATUSES.has(order.status));
  }

  // Explicit owner confirmation, never inferred from an empty balance/open-order response.
  closeByOperator(storageKey: string, expectedRevision: number, now = new Date()): TrackedOrder {
    const order = this.snapshot().orders[storageKey];
    if (!order || order.revision !== expectedRevision || order.environment !== "mock"
      || order.side !== "BUY" || order.orderStyle === "BROKER_STOP"
      || !PENDING_STATUSES.has(order.status) || !order.reconciliationRequired
      || tradingDate(new Date(String(order.createdAt)), order.market) >= tradingDate(now, order.market)) {
      throw new Error("운영자 종료 대상 또는 버전 불일치");
    }
    return this.record({ ...order, status: "CLOSED", reconciliationRequired: false,
      operatorClosure: { confirmedAt: now.toISOString(), basis: "OWNER_CONFIRMED_NOT_OPEN", previousStatus: order.status,
        previousRemainingQuantity: order.remainingQuantity, brokerTerminalReason: null },
      remainingQuantity: 0, reason: "사용자 확인: 현재 걸려 있지 않은 과거 주문 · 종료 사유 추정 없음 · 재주문 없음",
      orderCheck: { reasonCode: "OWNER_CONFIRMED_NOT_OPEN", lastSuccessAt: now.toISOString() } });
  }

  markPreviousDayOrdersForReconciliation(now = new Date()): TrackedOrder[] {
    const state = this.snapshot();
    const unresolved: TrackedOrder[] = [];
    for (const order of Object.values(state.orders)) {
      const updatedAt = new Date(String(order.createdAt || order.updatedAt || ""));
      if (["BROKER_STOP", "BROKER_TP"].includes(String(order.orderStyle)) || order.reconciliationRequired || !PENDING_STATUSES.has(order.status) || Number.isNaN(updatedAt.getTime())) continue;
      if (tradingDate(updatedAt, order.market) >= tradingDate(now, order.market)) continue;
      state.revision += 1;
      const saved = {
        ...order,
        reconciliationRequired: true,
        revision: state.revision,
        updatedAt: now.toISOString(),
      };
      state.orders[String(order.storageKey || order.orderNo)] = saved;
      unresolved.push(saved);
    }
    if (unresolved.length) this.write(state);
    return unresolved;
  }

  unnotifiedPending() {
    const state = this.snapshot();
    const pending = Object.values(state.orders).filter((order) => PENDING_STATUSES.has(order.status));
    if (!Array.isArray(state.recoveryNotifiedOrderNos)) {
      state.recoveryNotifiedOrderNos = pending.map((order) => String(order.orderNo));
      this.write(state);
      return [];
    }
    const notified = new Set(state.recoveryNotifiedOrderNos);
    return pending.filter((order) => !notified.has(String(order.orderNo)));
  }

  /** @param {TrackedOrder[]} orders */
  markRecoveryNotified(orders: TrackedOrder[]) {
    const state = this.snapshot();
    const notified = new Set(state.recoveryNotifiedOrderNos || []);
    for (const order of orders) notified.add(String(order.orderNo));
    state.recoveryNotifiedOrderNos = [...notified];
    this.write(state);
  }

  /** @param {OrderState} state */
  write(state: OrderState) {
    const temporary = `${this.file}.tmp`;
    const fd = fs.openSync(temporary, "w", 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, this.file);
    const directory = fs.openSync(require("node:path").dirname(this.file), "r");
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
}

module.exports = { OrderTracker, PENDING_STATUSES };
