"use strict";

// A lost order ACK is not rejection. Collect broker evidence without releasing the duplicate guard.
async function inspectUnknownOrders(broker, receipts, now = Date.now()) {
  if (broker.id !== "KIWOOM" || broker.environment !== "mock") return [];
  const updates = [];
  const checks = receipts.state.unknownOrderChecks ||= {};
  for (const [key, attempt] of Object.entries(receipts.state.attempts) as any[]) {
    if (!key.startsWith(`${broker.id}:`) || !["UNKNOWN", "SUBMITTING"].includes(attempt.status)) continue;
    const requestId = key.slice(broker.id.length + 1);
    if (broker.tracker.list().some(order => order.requestId === requestId)) continue;
    const record = receipts.state.signals[requestId]?.record;
    if (!record || record.payload.exchange === "KRX" || now - (checks[key]?.checkedAt || 0) < 300_000) continue;
    const submitted = Date.parse(attempt.submittedAt || record.receivedAt);
    if (!Number.isFinite(submitted) || now - submitted < 30_000) continue;
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" })
      .format(new Date(submitted)).replaceAll("-", "");
    const exchange = ({ NASDAQ: "ND", NYSE: "NY", AMEX: "NA" })[attempt.market];
    if (!exchange) continue;
    const symbol = attempt.symbol;
    let check;
    try {
      const api = broker.overseasClient;
      const history = await api.getUsHistoricalExecutions({ date, exchange, symbol });
      const open = await api.getUsOpenOrders({ date, exchange, symbol });
      const balance = await api.getUsBalance();
      if (!Array.isArray(history) || !Array.isArray(open) || !Array.isArray(balance.holdings)) throw Error("대조 자료 누락");
      if ([...history, ...open].some(row => row.symbol !== symbol || !row.orderNo || !["BUY", "SELL"].includes(row.side))) throw Error("대조 종목·주문 식별 불일치");
      const holdings = balance.holdings.filter(row => row.code === symbol);
      if (holdings.some(row => !Number.isInteger(row.quantity) || row.quantity < 0)) throw Error("보유 수량 확인 불가");
      const side = attempt.side || record.payload.action;
      check = { checkedAt: now, date, reason: "BROKER_EVIDENCE_REVIEW", quantity: holdings.reduce((sum, row) => sum + row.quantity, 0),
        historyOrderNos: history.filter(row => row.side === side).map(row => row.orderNo),
        openOrderNos: open.filter(row => row.side === side).map(row => row.orderNo) };
    } catch (error) { check = { checkedAt: now, date, reason: "QUERY_FAILED", error: String(error.message).slice(0, 500) }; }
    checks[key] = check;
    receipts.write();
    updates.push({ key, record, check });
  }
  return updates;
}

module.exports = { inspectUnknownOrders };
