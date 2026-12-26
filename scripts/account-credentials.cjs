"use strict";
const fs = require("node:fs");
const { parseEnv } = require("node:util");

// Explicit opt-in, credentials/identity only. Never inherit execution flags,
// journals, output channels, another broker, or external synchronization tokens.
function loadAccountCredentials(env = process.env) {
  if (!env.ACCOUNT_CREDENTIALS_FILE) return env;
  const source = parseEnv(fs.readFileSync(env.ACCOUNT_CREDENTIALS_FILE, "utf8"));
  for (const key of ["KIWOOM_LIVE_APP_KEY", "KIWOOM_LIVE_SECRET_KEY",
    "KIWOOM_LIVE_DOMESTIC_APP_KEY", "KIWOOM_LIVE_DOMESTIC_SECRET_KEY",
    "KIWOOM_LIVE_OVERSEAS_APP_KEY", "KIWOOM_LIVE_OVERSEAS_SECRET_KEY",
    // Optional read-only fallback quotes; this does not enable a KIS executor.
    "KIS_LIVE_APP_KEY", "KIS_LIVE_APP_SECRET", "KIS_LIVE_ACCOUNT_NO",
    "ACCOUNT_DISCORD_TOKEN", "ACCOUNT_SOURCE_CHANNEL_IDS", "ACCOUNT_SOURCE_BOT_IDS",
    "ACCOUNT_TARGET_GUILD_ID", "EXECUTOR_OWNER_ID"]) {
    if (env[key] === undefined && source[key]) env[key] = source[key];
  }
  return env;
}
module.exports = { loadAccountCredentials };
