"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

async function assertSecondStartIsSkipped(script, lockName) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-trading-start-"));
  const envFile = path.join(directory, "empty.env");
  fs.writeFileSync(envFile, "\n");
  const running = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    const lock = spawnSync("/usr/bin/shlock", ["-f", path.join(directory, lockName), "-p", String(running.pid)]);
    assert.equal(lock.status, 0, `${script} test could not acquire its fixture lock`);
    const result = spawnSync("sh", [script, envFile], { cwd: path.resolve(__dirname, ".."), encoding: "utf8", env: { ...process.env, TMPDIR: directory } });
    assert.equal(result.status, 0, `${script} did not skip an already-running instance: ${result.stderr}`);
    assert.match(result.stdout, /이미 실행 중/);
  } finally {
    running.kill();
    fs.rmSync(directory, { recursive: true });
  }
}

async function assertNamedExecutorIsSkipped() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-trading-start-"));
  const envFile = path.join(directory, ".env.account.leedonghun");
  fs.writeFileSync(envFile, "\n");
  const running = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    const lock = spawnSync("/usr/bin/shlock", ["-f", path.join(directory, "stock-trading-executor-.env.account.leedonghun.lock"), "-p", String(running.pid)]);
    assert.equal(lock.status, 0, "named executor test could not acquire its fixture lock");
    const result = spawnSync("sh", ["start-executor.sh", envFile], { cwd: path.resolve(__dirname, ".."), encoding: "utf8", env: { ...process.env, TMPDIR: directory } });
    assert.equal(result.status, 0, `named executor did not skip an already-running instance: ${result.stderr}`);
    assert.match(result.stdout, /이미 실행 중/);
  } finally {
    running.kill();
    fs.rmSync(directory, { recursive: true });
  }
}

async function assertOperatorEntriesShareLock() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "stock-trading-operator-lock-"));
  fs.copyFileSync(path.resolve(__dirname, "../start-executor.sh"), path.join(directory, "start-executor.sh"));
  fs.writeFileSync(path.join(directory, ".env.account.live"), "# synthetic; no credentials\n");
  const running = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    const lock = spawnSync("/usr/bin/shlock", ["-f", path.join(directory, "stock-trading-executor-.env.account.live.lock"), "-p", String(running.pid)]);
    assert.equal(lock.status, 0);
    for (const mode of ["", "--operator-first-start", "--operator-resume", "--operator-adopt-intc"]) {
      // The fixture contains no Node loader or entrypoint: lock rejection must happen first.
      const result = spawnSync("sh", [path.join(directory, "start-executor.sh"), ".env.account.live", mode], {
        encoding: "utf8", env: { ...process.env, TMPDIR: directory },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /이미 실행 중/);
    }
  } finally {
    running.kill();
    fs.rmSync(directory, { recursive: true });
  }
}

(async () => {
  const selected = spawnSync("sh", ["-c", ". ./scripts/use-project-node.sh; node --version"], {
    cwd: path.resolve(__dirname, ".."), encoding: "utf8", env: process.env,
  });
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout.trim(), fs.readFileSync(path.resolve(__dirname, "../.nvmrc"), "utf8").trim());
  await assertSecondStartIsSkipped("start-signal.sh", "stock-trading-signal.lock");
  await assertSecondStartIsSkipped("start-executor.sh", "stock-trading-executor-empty.env.lock");
  await assertNamedExecutorIsSkipped();
  await assertOperatorEntriesShareLock();
  console.log("start single-instance test OK");
})().catch((error) => { console.error(error); process.exitCode = 1; });
