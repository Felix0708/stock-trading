"use strict";
// Operator-run launcher. --dry-run never opens iTerm or starts services.
const fs = require("node:fs");
const path = require("node:path");
const { parseEnv } = require("node:util");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
for (const name of [".env.signal", ".env.account", ".env.account.live"]) {
  if (!fs.statSync(path.join(root, name)).isFile()) throw new Error("필수 설정 파일 없음: " + name);
}
const signalEnv = parseEnv(fs.readFileSync(path.join(root, ".env.signal"), "utf8"));
const webhookEnabled = signalEnv.WEBHOOK_ENABLED === "true";
const mockOnly = process.argv.includes("--mock-only");
const entries = [
  ["01 공통봇", "sh start-signal.sh"],
  ...(webhookEnabled ? [["02 웹훅터널", "sh start-tunnel.sh"]] : []),
  ["03 모의계좌", "START_ASSET_READER=false sh start-executor.sh"],
  ...(mockOnly ? [] : [["04 실계좌", "sh start-kiwoom-live-resume.sh"]]),
  ["05 자산조회", "sh start-asset-reader.sh"],
  ["06 알림수집", "sh start-lazy-notifications.sh"],
].map(([name, command]) => ({ name, command: "cd " + quote(root) + " && " + command }));
if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify(entries, null, 2));
} else {
  const script = `on run argv
    tell application "iTerm"
      activate
      set managementWindow to (create window with default profile)
      set expectedTabs to (count of argv) div 2
      repeat with tabIndex from 2 to expectedTabs
        tell managementWindow
          create tab with default profile
        end tell
      end repeat
      if (count of tabs of managementWindow) is not expectedTabs then
        error "탭 6개 생성 확인 실패: 서비스를 시작하지 않았습니다."
      end if
      repeat with tabIndex from 1 to expectedTabs
        set i to (tabIndex - 1) * 2 + 1
        set targetSession to current session of tab tabIndex of managementWindow
        tell targetSession
          set name to item i of argv
          write text (item (i + 1) of argv)
        end tell
      end repeat
      select tab 1 of managementWindow
    end tell
  end run`;
  const result = spawnSync("osascript", ["-", ...entries.flatMap(row => [row.name, row.command])], {
    input: script, encoding: "utf8", stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
