"use strict";

const { SIGNAL_CHANNELS, SIGNAL_MARKETS, marketChannelName } = require("../signals/signal-market");

function discordStructure(webhooks = false) {
  const signalCategories = [];
  if (webhooks) {
    for (const m of SIGNAL_MARKETS) {
      let group = signalCategories.find(([cat]) => cat === m.category);
      if (!group) { group = [m.category, []]; signalCategories.push(group); }
      for (const n of SIGNAL_CHANNELS) group[1].push(marketChannelName(m, n));
    }
  }
  const transports = webhooks ? [...new Set(SIGNAL_MARKETS.map(m => m.transport).filter(Boolean))] : [];
  return [
    ["🌐 투자위원회", ["라운지", "시장-브리핑", "종목-토론", "전략-연구"]],
    ...signalCategories,
    ["📚 투자기록", ["관심종목", ...(webhooks ? ["알람설정"] : []), "어닝-캘린더", "주요인사-포트폴리오", "기관-포트폴리오"]],
    // Account-specific channels are preserved and configured by their profile.
    // Do not recreate generic approvals or portfolios beside existing accounts.
    ["🤖 주문관리", ["시스템상태", ...transports]],
  ];
}

module.exports = { discordStructure };
