"use strict";

const SIGNAL_CHANNELS = ["시그널"];
const SIGNAL_MARKETS = [
  { id: "US", label: "미국", prefix: "미국", category: "📡 시그널", currency: "$", zone: "America/New_York", transport: "매매신호", legacy: "미국",
    exchanges: ["NASDAQ", "NYSE", "AMEX", "NYSEARCA", "ARCA", "ND", "NY", "NA", "BATS"] },
  { id: "KR", label: "국내", prefix: "국장", category: "📡 시그널", currency: "원", zone: "Asia/Seoul", transport: "매매신호", legacy: "국장",
    exchanges: ["KRX", "KOSPI", "KOSDAQ"] },
  { id: "JP", label: "일본", prefix: "일본", category: "📡 시그널", currency: "엔", zone: "Asia/Tokyo", transport: "매매신호", legacy: null,
    exchanges: ["TSE", "TSEJP", "JPX"] },
];

function signalMarket(record) {
  return SIGNAL_MARKETS.find(m => m.exchanges.includes(String(record?.payload?.exchange || "").toUpperCase()));
}

const marketChannelName = (market, name) => `${market.prefix}-${name}`;

// Duplicate display names across markets must never fall back to a different category.
function matchesSignalChannel(channel, name, category) {
  return channel.name === name && channel.isTextBased() && (!category || channel.parent?.name === category);
}

module.exports = { SIGNAL_CHANNELS, SIGNAL_MARKETS, signalMarket, marketChannelName, matchesSignalChannel };
