'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { SOURCE } = require('../scripts/lazy-notification-store.cjs');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-runner-test-'));
const code = fs.readFileSync(path.resolve(__dirname, '../scripts/collect-lazy-notifications.cjs'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const launcher = fs.readFileSync(path.resolve(__dirname, '../start-lazy-notifications.sh'), 'utf8');
const defaultCommand = launcher.split('\n').find(line => line.startsWith('exec node '));
assert.match(defaultCommand, /collect-lazy-notifications\.cjs --app-list "\$@"$/);
assert.ok(!defaultCommand.includes('--manage-inbox'), 'default startup must not create or control app windows');

async function main(appListEnabled = false, relayEnabled = false, manageInbox = false, shutdownSignal = null) {
  const runDirectory = path.join(directory, shutdownSignal || (manageInbox ? 'managed' : relayEnabled ? 'with-discord' : appListEnabled ? 'with-inbox' : 'banner-only'));
  let flushes = 0, timerCleared = false;
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let kills = 0;
  child.kill = () => { kills++; child.emit('exit', 0); return true; };
  let output = '', errors = '';
  const processStub = Object.assign(new EventEmitter(), {
    pid: process.pid, argv: appListEnabled ? ['node', 'collector', '--app-list', ...(manageInbox ? ['--manage-inbox'] : [])] : ['node', 'collector'],
    stdout: { write: text => { output += text; } },
    stderr: { write: text => { errors += text; } },
  });
  vm.runInNewContext(code, {
    __dirname: path.join(runDirectory, 'scripts'), process: processStub,
    clearInterval: () => { timerCleared = true; },
    setInterval: () => 1,
    require: name => {
      if (name === './lazy-notification-store.cjs') return require('../scripts/lazy-notification-store.cjs');
      if (name === './lazy-app-notification-store.cjs') return require('../scripts/lazy-app-notification-store.cjs');
      if (name === './lazy-notification-discord.cjs') return { createRelay: () => relayEnabled ? {
        flush: async () => { flushes++; return { state: 'ready' }; },
      } : null };
      if (name === 'node:child_process') return { spawn: (binary, args, options) => {
        assert.equal(path.basename(binary), 'lazy-notification-observer');
        assert.equal(JSON.stringify(args), JSON.stringify(appListEnabled ? ['--app-list', ...(manageInbox ? ['--manage-inbox'] : [])] : []));
        assert.deepEqual(Object.keys(options.env).sort(), ['LANG', 'PATH']);
        return child;
      } };
      assert.ok(['node:readline', 'node:path', 'node:fs'].includes(name), 'unexpected import');
      return require(name);
    },
  });
  const root = path.join(runDirectory, '.runtime/lazy-notifications');
  child.stdout.write(JSON.stringify({ kind: 'status', state: 'listening', callbacks: 2 }) + '\n');
  const event = { kind: 'notification', source: SOURCE, text: 'Lazy Alpha\n테스트 알림', observation: 'arrival' };
  child.stdout.write(JSON.stringify(event) + '\n');
  child.stdout.write(JSON.stringify(event) + '\n');
  await tick();
  const health = JSON.parse(fs.readFileSync(path.join(root, 'health.json'), 'utf8'));
  assert.equal(health.recorded, 1); assert.equal(health.ordersConnected, false);
  assert.equal(health.coverage, appListEnabled ? 'visible-notifications-and-open-app-inbox' : 'visible-notifications-only');
  assert.equal(health.appListEnabled, appListEnabled);
  assert.equal(health.manageInbox, manageInbox);
  assert.equal(health.schemaVersion, 4);
  assert.equal(health.state, appListEnabled ? 'collection-degraded' : 'listening');
  assert.equal(health.realtimeDeliveryVerified, false);
  assert.equal(health.lastFreshness, 'unknown');
  if (relayEnabled) {
    assert.equal(health.discord.state, 'ready');
    assert.ok(flushes >= 2, 'startup backlog and newly persisted records must be forwarded');
  } else assert.equal(flushes, 0);
  assert.equal(output.trim().split('\n').length, 1);
  assert.equal(output.includes('테스트 알림'), false, 'console must not echo content');
  if (appListEnabled) {
    const appEvent = { kind: 'app-notification', source: SOURCE,
      url: 'https://app.lazyalpha.io/s/NASDAQ-TSLA?tf=4H&at=2026-10-19T09:30',
      text: 'TSLA테슬라 피라미딩 4H 마감 기준 02:36' };
    child.stdout.write(JSON.stringify(appEvent) + '\n');
    child.stdout.write(JSON.stringify(appEvent) + '\n');
    child.stdout.write(JSON.stringify({ kind: 'status', state: 'listening', appListState: 'reading-inbox',
      appListItems: 1, appListWindows: 2, appListLimitReason: '', inboxManagerState: 'ready', inboxRestores: 1, inboxRefreshes: 2,
      lastInboxRefreshRequestedAt: '2026-10-21T12:00:00Z', lastAppListScan: '2026-10-20T05:00:00Z', windowReadError: -25204 }) + '\n');
    await tick();
    const appHealth = JSON.parse(fs.readFileSync(path.join(root, 'health.json'), 'utf8'));
    assert.equal(appHealth.appRecorded, 1);
    assert.equal(appHealth.recorded, 1, 'inbox and push observations must remain separate');
    assert.equal(appHealth.appListState, 'reading-inbox');
    assert.equal(appHealth.state, 'listening');
    assert.equal(appHealth.windowReadError, -25204);
    assert.equal(appHealth.appListWindows, 2);
    assert.equal(appHealth.inboxManagerState, 'ready');
    assert.equal(appHealth.inboxRestores, 1);
    assert.equal(appHealth.inboxRefreshes, 2);
    assert.equal(appHealth.appListLimitReason, '');
    assert.equal(output.includes('TSLA'), false);
    child.stdout.write(JSON.stringify({ kind: 'status', state: 'listening', appListState: 'inbox-not-open' }) + '\n');
    await tick();
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'health.json'), 'utf8')).state, 'collection-degraded');
    child.stdout.write(JSON.stringify({ kind: 'status', state: 'listening', appListState: 'scan-incomplete', appListLimitReason: 'time' }) + '\n');
    await tick();
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'health.json'), 'utf8')).appListLimitReason, 'time');
    child.stdout.write(JSON.stringify({ kind: 'status', state: 'listening', appListLimitReason: 'PRIVATE_CONTENT' }) + '\n');
    await tick();
    assert.equal(fs.readFileSync(path.join(root, 'health.json'), 'utf8').includes('PRIVATE_CONTENT'), false);
  } else {
    assert.equal(fs.existsSync(path.join(root, 'app-notifications.jsonl')), false);
  }
  if (shutdownSignal) processStub.emit(shutdownSignal);
  else child.stdout.write(JSON.stringify({ ...event, source: 'another.app', text: 'PRIVATE_CONTENT' }) + '\n');
  await tick();
  assert.equal(processStub.exitCode, shutdownSignal ? 0 : 1); assert.equal(kills, 1);
  assert.equal(timerCleared, true);
  assert.equal(fs.existsSync(path.join(root, 'collector.pid')), false);
  assert.equal(fs.readFileSync(path.join(root, 'notifications.jsonl'), 'utf8').includes('PRIVATE_CONTENT'), false);
  assert.equal(errors.includes('PRIVATE_CONTENT'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'health.json'), 'utf8')).state, shutdownSignal ? 'stopped' : 'invalid-adapter-input');
  processStub.emit('SIGTERM'); assert.equal(kills, 1, 'shutdown must be idempotent');
  console.log('PASS: native adapter wiring, private environment, health, duplicate pipeline, fail-closed input, shutdown');
}
main().then(() => main(true)).then(() => main(true, true)).then(() => main(true, true, true)).then(() => main(true, true, false, 'SIGHUP')).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(directory, { recursive: true }));
