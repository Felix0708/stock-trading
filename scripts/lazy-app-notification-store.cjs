'use strict';

// Local inbox observations only. A bar date is not a push delivery timestamp.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { SOURCE } = require('./lazy-notification-store.cjs');

function validateAppNotification(event) {
  if (event?.source !== SOURCE || event.kind !== 'app-notification') throw new Error('Invalid app source');
  if (typeof event.text !== 'string' || !event.text.trim() || event.text.length > 16000) throw new Error('Invalid app text');
  const url = new URL(event.url);
  if (url.protocol !== 'https:' || url.host !== 'app.lazyalpha.io' || url.username || url.password || url.hash) throw new Error('Invalid app URL');
  const keys = [...url.searchParams.keys()].sort().join(',');
  const symbol = /^\/s\/([A-Z]+)-([A-Z0-9.]+)$/.exec(url.pathname);
  const notice = url.pathname === '/notices' && keys === 'id' && /^\d+$/.test(url.searchParams.get('id'));
  const timeframe = url.searchParams.get('tf'), barReference = url.searchParams.get('at');
  if (!notice && !(symbol && keys === 'at,tf' && /^(5M|15M|30M|1H|4H|1D|1W|1M)$/.test(timeframe) &&
      /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/.test(barReference))) throw new Error('Invalid app item');
  url.searchParams.sort();
  const text = event.text.trim();
  // Relative UI clock labels change while the underlying notification does not.
  const clock = text.match(/\s+(?:\d{2}:\d{2}|방금(?:\s*전)?|\d+\s*(?:초|분|시간|일)\s*전|어제|오늘|\d{1,2}월\s*\d{1,2}일|\d{4}[.-]\d{1,2}[.-]\d{1,2})$/);
  const content = clock ? text.slice(0, clock.index).trim() : text;
  if (!content) throw new Error('Empty app content');
  return { url: url.href, text, content, displayTime: clock?.[0].trim() ?? null,
    symbol: symbol?.[2] ?? null, timeframe: notice ? null : timeframe,
    barReference: notice ? null : barReference };
}

class AppNotificationStore {
  constructor(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'app-notifications.jsonl');
    this.seen = new Set();
    // Inbox is a bounded UI history, not market ticks.
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        try {
          const row = JSON.parse(line);
          const item = validateAppNotification({ ...row, kind: 'app-notification' });
          this.seen.add(this.fingerprint(item));
        } catch { /* Keep incomplete historical rows, but never trust them. */ }
      }
    }
  }
  fingerprint(item) {
    return createHash('sha256').update(item.url + '\n' + item.content).digest('hex');
  }
  ingest(event, now = Date.now()) {
    const item = validateAppNotification(event), fingerprint = this.fingerprint(item);
    if (!Number.isFinite(now)) throw new Error('Invalid observation time');
    if (this.seen.has(fingerprint)) return null;
    const row = { id: randomUUID(), source: SOURCE, ...item, fingerprint,
      observedAt: new Date(now).toISOString(), sourceEventAt: null,
      observation: 'app-inbox', freshness: 'unknown', eligibleForOrders: false,
      orderConnection: false, verification: 'visible-app-inbox-only' };
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeSync(fd, '\n' + JSON.stringify(row) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this.seen.add(fingerprint);
    return row;
  }
}
module.exports = { AppNotificationStore, validateAppNotification };
