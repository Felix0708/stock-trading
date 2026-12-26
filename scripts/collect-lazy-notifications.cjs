'use strict';

// Capture plus optional Discord observation cards. No trading or broker imports.
const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { NotificationStore } = require('./lazy-notification-store.cjs');
const { AppNotificationStore } = require('./lazy-app-notification-store.cjs');
const { createRelay } = require('./lazy-notification-discord.cjs');

const directory = path.resolve(__dirname, '../.runtime/lazy-notifications');
const store = new NotificationStore(directory);
const appListEnabled = process.argv?.includes('--app-list') ?? false;
const manageInbox = appListEnabled && (process.argv?.includes('--manage-inbox') ?? false);
const appStore = appListEnabled ? new AppNotificationStore(directory) : null;
const lockFile = path.join(directory, 'collector.pid');
const healthFile = path.join(directory, 'health.json');
let lock;
try { lock = fs.openSync(lockFile, 'wx', 0o600); }
catch (error) {
  if (error.code !== 'EEXIST') throw error;
  const pid = Number(fs.readFileSync(lockFile, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid collector lock; inspect before removing');
  try { process.kill(pid, 0); throw new Error('Collector already running'); }
  catch (probeError) {
    if (probeError.code !== 'ESRCH') throw probeError;
    fs.unlinkSync(lockFile);
    lock = fs.openSync(lockFile, 'wx', 0o600);
  }
}
fs.writeSync(lock, String(process.pid)); fs.closeSync(lock);
let state = { state: 'starting', pid: process.pid, ordersConnected: false, recorded: 0,
  appRecorded: 0, appListEnabled, manageInbox,
  schemaVersion: 4, coverage: appListEnabled ? 'visible-notifications-and-open-app-inbox' : 'visible-notifications-only', realtimeDeliveryVerified: false };
function health(update) {
  state = { ...state, ...update, updatedAt: new Date().toISOString(), ordersConnected: false };
  const temporary = healthFile + '.' + process.pid;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, healthFile);
}
let child;
let stopping = false;
let relay;
let relayTimer;
try { relay = createRelay(path.resolve(__dirname, '..'), directory); }
catch { state.discord = { state: 'configuration-error' }; }
async function forwardRecords() {
  if (!relay || stopping) return;
  const result = await relay.flush();
  if (!stopping) health({ discord: result });
}
function stop(code, reason) {
  if (stopping) return;
  stopping = true;
  clearInterval(relayTimer);
  child?.kill('SIGTERM');
  health({ state: reason });
  try { fs.unlinkSync(lockFile); } catch {}
  process.exitCode = code;
}
process.on('SIGINT', () => stop(0, 'stopped'));
process.on('SIGTERM', () => stop(0, 'stopped'));
process.on('SIGHUP', () => stop(0, 'stopped'));
child = spawn(path.resolve(__dirname, '../.runtime/lazy-notification-observer'), appListEnabled ? ['--app-list', ...(manageInbox ? ['--manage-inbox'] : [])] : [], {
  stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
});
child.on('error', () => stop(1, 'adapter-start-failed'));
// Native diagnostics must not accidentally become a route for unrelated notification text.
child.stderr.on('data', () => health({ diagnostic: 'native-stderr-received' }));
child.on('exit', code => stop(code === 0 ? 0 : 1, code === 2 ? 'accessibility-denied' : 'adapter-exited'));
health({ state: 'starting' });
if (relay) {
  relayTimer = setInterval(() => { void forwardRecords(); }, 15000);
  void forwardRecords();
} else if (!state.discord) health({ discord: { state: 'disabled' } });
process.stderr.write('Lazy Alpha collection only. Orders disconnected. Visible notifications only; hidden/sleeping notifications can be delayed. Observation time is not signal time.\n');
if (appListEnabled) process.stderr.write(manageInbox
  ? 'Dedicated Lazy Alpha inbox window recovery enabled; refresh requested every 60 seconds. App may briefly activate. No orders.\n'
  : 'Read-only inbox fallback: requires an open /notifications window; no automatic refresh.\n');
const input = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
input.on('line', line => {
  if (stopping || !line.trim()) return;
  try {
    if (line.length > 65536) throw new Error('Input too large');
    const event = JSON.parse(line);
    if (event.kind === 'status') {
      if (!['listening', 'polling-only', 'accessibility-denied', 'notification-center-unavailable', 'observer-failed'].includes(event.state)) throw new Error('Invalid status');
      const appHealthy = event.appListState === 'reading-inbox';
      health({ state: appListEnabled && !appHealthy ? 'collection-degraded' : event.state,
        bannerState: event.state, callbacks: Number(event.callbacks) || 0, scans: Number(event.scans) || 0,
        visibleWindows: Number(event.visibleWindows) || 0, captured: Number(event.captured) || 0,
        windowReadError: Number(event.windowReadError) || 0,
        appListState: ['disabled', 'accessibility-denied', 'app-not-running', 'inbox-not-open', 'reading-inbox', 'scan-incomplete'].includes(event.appListState) ? event.appListState : 'unknown',
        appListItems: Number(event.appListItems) || 0,
        appListWindows: Number(event.appListWindows) || 0,
        appListLimitReason: ['', 'depth', 'nodes', 'time', 'accessibility-error'].includes(event.appListLimitReason) ? event.appListLimitReason : '',
        inboxManagerState: ['disabled', 'starting', 'accessibility-denied', 'launching', 'app-not-installed', 'launch-failed', 'window-create-unconfirmed', 'creating-window', 'new-window-unavailable', 'waiting-page', 'ready', 'navigation-required', 'navigation-failed', 'opening-inbox', 'window-released', 'refresh-requested', 'refresh-failed'].includes(event.inboxManagerState) ? event.inboxManagerState : 'unknown',
        inboxRestores: Number(event.inboxRestores) || 0,
        inboxRefreshes: Number(event.inboxRefreshes) || 0,
        lastInboxRefreshRequestedAt: typeof event.lastInboxRefreshRequestedAt === 'string' && Number.isFinite(Date.parse(event.lastInboxRefreshRequestedAt)) ? event.lastInboxRefreshRequestedAt : null,
        lastAppListScan: typeof event.lastAppListScan === 'string' && Number.isFinite(Date.parse(event.lastAppListScan)) ? event.lastAppListScan : null });
      return;
    }
    if (event.kind === 'app-notification') {
      if (!appStore) throw new Error('App inbox not enabled');
      const row = appStore.ingest(event);
      if (row) {
        health({ appRecorded: state.appRecorded + 1, lastAppObservedAt: row.observedAt });
        process.stdout.write(JSON.stringify({ appRecorded: row.id, observedAt: row.observedAt }) + '\n');
        void forwardRecords();
      }
      return;
    }
    if (event.kind !== 'notification') throw new Error('Invalid event');
    const row = store.ingest(event);
    if (row) {
      health({ recorded: state.recorded + 1, lastRecordedAt: row.receivedAt, lastObservedAt: row.observedAt, lastFreshness: row.freshness });
      process.stdout.write(JSON.stringify({ recorded: row.id, receivedAt: row.receivedAt }) + '\n');
      void forwardRecords();
    }
  } catch {
    // Do not leak unrelated notification text in error logs.
    process.stderr.write('Rejected invalid notification input.\n');
    stop(1, 'invalid-adapter-input');
    input.close();
    child.stdout.destroy();
  }
});
