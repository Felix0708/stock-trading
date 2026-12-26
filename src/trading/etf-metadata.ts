"use strict";

// Issuer investment objectives reviewed 2026-12-26; not inferred from ticker/name.
// Same 30-day freshness check as stock metadata. Never renew this date on startup.
// ponytail: primary-theme buckets, not constituent look-through; add holdings weights
// only if portfolio policy starts limiting cross-theme underlying-stock exposure.
const profiles = {
  QQQ: ["미국 대형 성장주 ETF", "https://www.invesco.com/qqq-etf/en/about.html"],
  SOXX: ["반도체및반도체장비", "https://www.ishares.com/us/products/239705/ishares-phlx-semiconductor-etf"],
  GLD: ["금 현물", "https://www.ssga.com/us/en/individual/etfs/spdr-gold-shares-gld"],
  XLV: ["헬스케어 ETF", "https://www.ssga.com/us/en/individual/etfs/state-street-health-care-select-sector-spdr-etf-xlv"],
  XBI: ["바이오", "https://www.ssga.com/us/en/individual/etfs/state-street-spdr-sp-biotech-etf-xbi"],
  IGV: ["소프트웨어및IT서비스", "https://www.ishares.com/us/products/239771/"],
  COPX: ["금속및채광", "https://www.globalxetfs.com/funds/copx/"],
  MOO: ["농업 ETF", "https://www.vaneck.com/us/en/investments/agribusiness-etf-moo/overview/"],
  ARKG: ["바이오", "https://www.ark-funds.com/funds/arkg"],
};

const verifiedEtfs = Object.fromEntries(Object.entries(profiles).map(([symbol, [sector, source]]) => [symbol, {
  kind: "ETF", sector, source, leveraged: false, inverse: false, verifiedAt: "2026-12-26T00:00:00.000Z",
}]));

module.exports = { verifiedEtfs };
