"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const result = spawnSync(process.execPath, ["scripts/start-management-iterm.cjs", "--dry-run"], {
  cwd: root, encoding: "utf8",
});
assert.equal(result.status, 0, result.stderr);
const entries = JSON.parse(result.stdout);
const bootstrap = spawnSync('/bin/sh', ['start-management.sh', '--dry-run'], {
  cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
});
assert.equal(bootstrap.status, 0, bootstrap.stderr);
assert.deepEqual(JSON.parse(bootstrap.stdout), entries, 'launch works without Node in shell PATH');
assert.equal(entries.length, 6);
assert.equal(new Set(entries.map(row => row.command)).size, 6);
assert.deepEqual(entries.map(row => row.name.slice(0, 2)), ["01", "02", "03", "04", "05", "06"]);
const launcher = fs.readFileSync(path.join(root, "scripts/start-management-iterm.cjs"), "utf8");
const tabCheck = launcher.indexOf("if (count of tabs of managementWindow) is not expectedTabs then");
assert.ok(tabCheck >= 0 && tabCheck < launcher.indexOf("write text"), "verify all tabs before starting any service");
assert.match(launcher, /current session of tab tabIndex of managementWindow/);
assert.match(entries[1].command, /sh start-tunnel.sh$/);
assert.match(entries[2].command, /START_ASSET_READER=false sh start-executor.sh$/);
assert.match(entries[3].command, /sh start-kiwoom-live-resume.sh$/);
assert.ok(entries.every(row => !/nohup|&$/.test(row.command)));
assert.match(fs.readFileSync(path.join(root, "start-executor.sh"), "utf8"), /\$\{START_ASSET_READER:-true\}/);
const mockOnlyRes = spawnSync("/bin/sh", ["start-management.sh", "--mock-only", "--dry-run"], {
  cwd: root, encoding: "utf8",
});
assert.equal(mockOnlyRes.status, 0, mockOnlyRes.stderr);
const mockEntries = JSON.parse(mockOnlyRes.stdout);
assert.equal(mockEntries.length, 5);
assert.ok(mockEntries.every(row => !row.command.includes("start-kiwoom-live-resume.sh")));
assert.ok(mockEntries.some(row => row.command.endsWith("sh start-tunnel.sh")));
console.log("management iTerm launch plan OK (no services started)");
