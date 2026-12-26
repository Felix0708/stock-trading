'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SOURCE } = require('../scripts/lazy-notification-store.cjs');
const { AppNotificationStore } = require('../scripts/lazy-app-notification-store.cjs');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-app-test-'));
try {
  const store = new AppNotificationStore(directory);
  const event = { kind: 'app-notification', source: SOURCE,
    url: 'https://app.lazyalpha.io/s/NYSE-VSXY?tf=1D&at=2026-10-19',
    text: 'VSXY빅토리아 시크릿 VCP 형성 일봉 마감 기준 05:11' };
  const row = store.ingest(event);
  assert.equal(row.symbol, 'VSXY');
  assert.equal(row.timeframe, '1D');
  assert.equal(row.barReference, '2026-10-19');
  assert.equal(row.sourceEventAt, null);
  assert.equal(row.eligibleForOrders, false);
  assert.equal(row.orderConnection, false);
  assert.equal(row.displayTime, '05:11');
  assert.equal(store.ingest(event), null);
  assert.equal(new AppNotificationStore(directory).ingest({ ...event, text: event.text.replace('05:11', '어제') }), null);
  assert.equal(store.ingest({ ...event, url: 'https://app.lazyalpha.io/s/NYSE-VSXY?at=2026-10-19&tf=1D', text: event.text.replace('05:11', '10월 20일') }), null);
  assert.equal(store.ingest({ ...event, text: event.text.replace('05:11', '3분 전') }), null, 'relative minute clock must dedup');
  assert.equal(store.ingest({ ...event, text: event.text.replace('05:11', '방금 전') }), null, 'relative just-now clock must dedup');
  assert.ok(store.ingest({ ...event, text: event.text.replace('VCP 형성', '최종청산') }), 'different signal on same bar survives');
  assert.ok(store.ingest({ ...event, url: event.url.replace('1D', '4H') }), 'timeframes remain separate');
  assert.ok(store.ingest({ ...event, url: 'https://app.lazyalpha.io/s/NYSE-VSXY?tf=15M&at=2026-10-19T10:15' }), 'intraday timeframes supported');
  for (const url of ['https://other.test/s/NYSE-VSXY?tf=1D&at=2026-10-19',
    'https://app.lazyalpha.io.evil.test/', 'https://user:pass@app.lazyalpha.io/notices?id=1',
    'https://app.lazyalpha.io/settings', 'https://app.lazyalpha.io/s/NYSE-VSXY?tf=1D',
    event.url + '&token=secret', event.url + '&tf=1D']) {
    assert.throws(() => store.ingest({ ...event, url }));
  }
  assert.throws(() => store.ingest({ ...event, source: 'other.app' }));
  assert.throws(() => store.ingest({ ...event, text: '' }));
  assert.ok(store.ingest({ ...event, url: 'https://app.lazyalpha.io/notices?id=13', text: '업데이트 공지 어제' }));
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  console.log('PASS: inbox source and URL isolation, historical time separation, restart dedup, separate signals; no orders');
} finally {
  fs.rmSync(directory, { recursive: true });
}
