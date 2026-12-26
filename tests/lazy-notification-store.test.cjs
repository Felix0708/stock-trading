'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NotificationStore, SOURCE } = require('../scripts/lazy-notification-store.cjs');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-notification-test-'));
try {
  const store = new NotificationStore(directory);
  const input = { source: SOURCE, text: 'Lazy Alpha\nSNOW 모멘텀 SELL · 최종청산 일봉 마감 기준', observation: 'arrival' };
  const now = Date.now();
  assert.throws(() => store.ingest({ ...input, source: 'other.app' }), /source/);
  assert.throws(() => store.ingest({ ...input, text: '' }), /text/);
  assert.throws(() => store.ingest({ ...input, observation: 'trade' }), /observation/);
  assert.equal(fs.existsSync(store.file), false);
  const first = store.ingest(input, now);
  assert.equal(first.orderConnection, false);
  assert.equal(first.verification, 'raw-notification-only');
  assert.equal(first.text, input.text);
  assert.equal(first.observation, 'observed', 'arrival callback must not assert real-time delivery');
  assert.equal(first.freshness, 'unknown');
  assert.equal(first.sourceEventAt, null);
  assert.equal(first.eligibleForOrders, false);
  assert.equal(first.observedAt, first.receivedAt);
  assert.equal(store.ingest(input, now + 100), null);
  assert.equal(new NotificationStore(directory).ingest(input, now + 1000), null);
  assert.ok(store.ingest({ ...input, notificationId: '00000000-0000-0000-0000-000000000001' }, now + 1001));
  assert.ok(store.ingest({ ...input, notificationId: '00000000-0000-0000-0000-000000000002' }, now + 1002), 'identical text from distinct notifications must survive');
  const identified = { ...input, notificationId: 'abcdefab-0000-0000-0000-000000000001' };
  assert.ok(store.ingest(identified, now + 1003));
  assert.equal(store.ingest(identified, now + 86400000), null, 'opening old notifications must not duplicate them');
  assert.equal(new NotificationStore(directory).ingest({ ...identified, notificationId: identified.notificationId.toUpperCase() }, now + 86400000), null);
  assert.ok(store.ingest({ ...identified, text: '수정된 알림 내용' }, now + 1004), 'same ID with changed content is retained as unverified observation');
  assert.ok(store.ingest({ ...input, text: 'Lazy Alpha 테스트 알림' }, now + 2000));
  assert.ok(store.ingest(input, now + 61001), 'later identical notifications must not be permanently discarded');
  fs.appendFileSync(store.file, '{"interrupted":');
  const recovered = new NotificationStore(directory);
  assert.ok(recovered.ingest({ ...input, text: '새 알림' }, now + 62000));
  const rows = fs.readFileSync(store.file, 'utf8').split('\n').filter(Boolean);
  assert.equal(JSON.parse(rows.at(-1)).text, '새 알림');
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  // An old identified row outside the previous 1 MiB tail must remain deduplicated.
  fs.appendFileSync(store.file, '\n' + ' '.repeat(1100000) + '\n');
  assert.equal(new NotificationStore(directory).ingest(identified, now + 172800000), null);
  console.log('PASS: source isolation, raw preservation, duplicate/restart handling, crash recovery, private file mode; no orders');
} finally {
  fs.rmSync(directory, { recursive: true });
}
