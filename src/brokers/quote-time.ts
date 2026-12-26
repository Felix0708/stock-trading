"use strict";

// Broker clocks may retain the prior business date and count past midnight
// (Kiwoom: 20261007 27:02 == New York 2026-10-08 03:02).
// Compare wall-clock fields, never label the HTTP receipt time as quote time.
function freshQuoteTime(date: unknown, time: unknown, timeZone: string, now = Date.now(), extended = false) {
  const d = String(date), t = String(time).replaceAll(":", "");
  if (!/^\d{8}$/.test(d) || !/^\d{4}(\d{2})?$/.test(t)
    || !["America/New_York", "Asia/Seoul"].includes(timeZone)) throw Error("호가 시각 형식 확인 필요");
  const hour = Number(t.slice(0, 2)), minute = Number(t.slice(2, 4)), second = Number(t.slice(4) || 0);
  const day = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10).replaceAll("-", "") !== d
    || hour > (extended ? 47 : 23) || minute > 59 || second > 59) throw Error("호가 시각 범위 확인 필요");
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const wallNow = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`) + now % 1000;
  const age = wallNow - (day + (hour * 3600 + minute * 60 + second) * 1000);
  if (age < 0 || age >= 60000) throw Error("현재 거래일·분의 호가 증빙 필요");
  return now - age;
}

module.exports = { freshQuoteTime };
