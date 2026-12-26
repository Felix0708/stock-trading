"use strict";
const fs = require("node:fs");
const orderId = value => String(value).replace(/^0+(?=\d)/, "");

// Explicit owner-confirmed orders only; never turn unknown broker orders into bot holdings.
function loadManualOrders(file) {
  if (!file) return [];
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(rows) || rows.some(r => !r || r.owner !== "MANUAL" || r.side !== "BUY"
    || !/^\d{8}$/.test(r.date) || !/^\d{1,9}$/.test(r.orderNo) || !/^[A-Z][A-Z0-9.-]{0,11}$/.test(r.symbol)
    || !["ND", "NY", "NA"].includes(r.exchange) || !Number.isSafeInteger(r.orderQuantity) || r.orderQuantity < 1
    || !Number.isFinite(r.limitPrice) || r.limitPrice <= 0)
    || new Set(rows.map(r => `${r.date}:${orderId(r.orderNo)}`)).size !== rows.length) throw Error("수동 주문 확인 목록 형식 오류");
  return rows;
}

function matchesManualOpen(row, manual) {
  const queryDate = row.date || new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()).replaceAll("-", "");
  return row.side === "BUY" && manual.side === "BUY" && orderId(row.orderNo) === orderId(manual.orderNo)
    && row.symbol === manual.symbol && queryDate === manual.date
    && Number.isSafeInteger(row.remainingQuantity) && row.remainingQuantity > 0
    && row.remainingQuantity === manual.remainingQuantity && row.limitPrice === manual.limitPrice;
}

async function manualOrderSnapshot(client, confirmed, orders = []) {
  const pending = [], groups = new Map<string, any[]>();
  for (const row of confirmed) {
    // A manual declaration cannot relabel an order already owned by this program.
    if (orders.some(o => orderId(o.orderNo) === orderId(row.orderNo))) throw Error("수동·자동 주문번호 충돌 · 대조 필요");
    const key = `${row.date}:${row.exchange}:${row.symbol}`;
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  for (const group of groups.values()) {
    const rows = await client.getUsHistoricalExecutions(group[0]);
    if (!Array.isArray(rows)) throw Error("수동 주문 이력 조회 실패");
    let datedOpen;
    for (const approved of group) {
      const matches = rows.filter(r => orderId(r.orderNo) === orderId(approved.orderNo));
      const r = matches[0];
      if (matches.length !== 1 || r.symbol !== approved.symbol || r.side !== "BUY" || r.date !== approved.date
        || r.orderQuantity !== approved.orderQuantity || r.brokerLimitPrice !== approved.limitPrice || !["00", "지정가"].includes(r.brokerOrderType)
        || ![r.filledQuantity, r.remainingQuantity].every(n => Number.isSafeInteger(n) && n >= 0)
        || r.filledQuantity + r.remainingQuantity > r.orderQuantity) throw Error("확인된 수동 주문의 수량·가격·이력 불일치");
      const cancelled = r.remainingQuantity === 0 && /취소|거부|거절/.test(r.rawStatus || "") && !/접수|요청|대기/.test(r.rawStatus || "");
      const zeroRemainder = r.remainingQuantity === 0 && (r.rawStatus === "무효주문"
        || (r.rawStatus === "부분체결" && r.filledQuantity > 0 && r.filledQuantity < r.orderQuantity));
      if (zeroRemainder) {
        // Kiwoom can retain the partial-fill label after the unfilled remainder ends.
        // Require dated zero-remaining history AND no contradictory dated open order.
        datedOpen ??= await client.getUsOpenOrders({ date: approved.date, symbol: approved.symbol, exchange: approved.exchange });
        if (!Array.isArray(datedOpen)) throw Error("수동 주문 날짜별 미체결 목록 형식 오류");
        const matches = datedOpen.filter(o => orderId(o.orderNo) === orderId(approved.orderNo));
        if (matches.length > 1 || matches.some(o => o.symbol !== approved.symbol || o.side !== "BUY"
          || (o.date && o.date !== approved.date) || o.limitPrice !== approved.limitPrice || o.remainingQuantity !== 0)) {
          throw Error("수동 주문 종료 이력과 날짜별 미체결 불일치");
        }
      }
      if (!cancelled && !zeroRemainder && r.filledQuantity + r.remainingQuantity !== r.orderQuantity) throw Error("수동 주문 종료 증빙 미확인");
      if (r.remainingQuantity > 0) pending.push({ ...approved, remainingQuantity: r.remainingQuantity });
    }
  }
  const open = await client.getUsOpenOrders();
  if (!Array.isArray(open)) throw Error("미체결 목록 형식 오류");
  if (new Set(open.map(o => orderId(o.orderNo))).size !== open.length) throw Error("미체결 주문번호 중복 · 대조 필요");
  const date = value => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(value));
  const unmatched = open.filter(row => {
    const managed = orders.filter(o => orderId(o.orderNo) === orderId(row.orderNo) && o.environment === "live"
      && o.symbol === row.symbol && o.side === row.side && Number.isFinite(Date.parse(o.createdAt)) && date(o.createdAt) === date(Date.now())
      && ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
    if (managed.length === 1 && Number.isSafeInteger(row.remainingQuantity) && row.remainingQuantity >= 0
      && Number.isSafeInteger(managed[0].orderQuantity) && row.remainingQuantity <= managed[0].orderQuantity) return false;
    return pending.filter(m => matchesManualOpen(row, m)).length !== 1;
  });
  if (unmatched.length) throw Object.assign(Error("장부·수동 확인 목록 밖 미체결"), {
    code: "UNMATCHED_OPEN_ORDERS", openOrderSummary: unmatched.map(r => ({ symbol: r.symbol, side: r.side, remainingQuantity: r.remainingQuantity })) });
  // Missing from today's query is NOT terminal proof. Dated history still reserves it.
  return { pending, open, digest: JSON.stringify({ pending, open }) };
}

function cashAfterReservations(buyingPower, settlementCash, pending, orders, cost) {
  const buys = orders.filter(o => o.side === "BUY" && ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
  if (!Number.isFinite(settlementCash) || !Number.isFinite(buyingPower) || buyingPower < 0 || !Number.isFinite(cost) || cost < 0
    || [...pending, ...buys].some(o => !Number.isSafeInteger(o.remainingQuantity) || o.remainingQuantity < 0 || !Number.isFinite(o.limitPrice) || o.limitPrice <= 0)) throw Error("미체결 예약금·결제예정 현금 확인 필요");
  const reserved = [...pending, ...buys].reduce((sum, o) => sum + o.remainingQuantity * o.limitPrice * (1 + cost), 0);
  // Buying power may already deduct reservations. Never subtract them from it twice.
  return Math.max(0, Math.min(buyingPower, settlementCash - reserved));
}

module.exports = { loadManualOrders, matchesManualOpen, manualOrderSnapshot, cashAfterReservations };
