'use strict';

// Collection only: no account config, broker imports, network or order queue.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const SOURCE = 'com.apple.Safari.WebApp.8D132675-9FF2-49C8-82AD-7A1B26F8187F';

function validate(input) {
  if (!input || input.source !== SOURCE) throw new Error('Unexpected notification source');
  if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 16000) {
    throw new Error('Invalid notification text');
  }
  if (!['arrival', 'observed', 'reconcile', 'baseline'].includes(input.observation)) throw new Error('Invalid observation type');
  const notificationId = input.notificationId || '';
  if (typeof notificationId !== 'string' || (notificationId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(notificationId))) throw new Error('Invalid notification ID');
  // An AX callback can expose days-old cards. It is not proof of push delivery time.
  return { source: SOURCE, text: input.text.trim(), observation: input.observation === 'arrival' ? 'observed' : input.observation,
    notificationId: notificationId.toUpperCase() };
}

function fingerprintOf(payload) {
  return createHash('sha256').update(payload.source + '\n' + payload.notificationId + '\n' + payload.text).digest('hex');
}

class NotificationStore {
  constructor(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'notifications.jsonl');
    this.recent = new Map();
    this.seen = new Set();
    // Stable notification identities survive restarts and the entire log, not just its tail.
    if (fs.existsSync(this.file)) {
      const fd = fs.openSync(this.file, 'r');
      try {
        const remember = line => {
          if (!line) return;
          try {
            const row = JSON.parse(line);
            const payload = validate(row), fingerprint = fingerprintOf(payload);
            if (payload.notificationId) this.seen.add(fingerprint);
            else if (Number.isFinite(Date.parse(row.receivedAt))) {
              this.recent.set(fingerprint, Date.parse(row.receivedAt));
            }
          } catch { /* A crash can leave an incomplete final line; never execute or trust it. */ }
        };
        const buffer = Buffer.alloc(65536), decoder = new StringDecoder('utf8');
        let pending = '', size;
        while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          pending += decoder.write(buffer.subarray(0, size));
          let end;
          while ((end = pending.indexOf('\n')) !== -1) {
            remember(pending.slice(0, end)); pending = pending.slice(end + 1);
          }
        }
        remember(pending + decoder.end());
      } finally { fs.closeSync(fd); }
    }
  }

  ingest(input, now = Date.now()) {
    const payload = validate(input);
    if (!Number.isFinite(now)) throw new Error('Invalid observation time');
    const fingerprint = fingerprintOf(payload);
    if (payload.notificationId && this.seen.has(fingerprint)) return null;
    for (const [key, when] of this.recent) if (now - when > 60000) this.recent.delete(key);
    // shortcut: cards without an OS UUID have only 60-second text dedup, never trade idempotency.
    const previous = this.recent.get(fingerprint);
    if (previous !== undefined && now >= previous && now - previous <= 60000) return null;
    const row = {
      id: randomUUID(), receivedAt: new Date(now).toISOString(), ...payload, fingerprint,
      schemaVersion: 2, observedAt: new Date(now).toISOString(), sourceEventAt: null,
      freshness: 'unknown', eligibleForOrders: false,
      verification: 'raw-notification-only', orderConnection: false,
    };
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      // Leading newline separates a prior crash-truncated line from the new complete record.
      fs.writeSync(fd, '\n' + JSON.stringify(row) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this.recent.set(fingerprint, now);
    if (payload.notificationId) this.seen.add(fingerprint);
    return row;
  }
}

module.exports = { NotificationStore, SOURCE, validate };
