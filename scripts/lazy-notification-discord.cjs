'use strict';

// Observation cards only: deliberately no trading envelope, account config or broker imports.
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');
const { createHash } = require('node:crypto');
const { SOURCE, validate } = require('./lazy-notification-store.cjs');
const { validateAppNotification } = require('./lazy-app-notification-store.cjs');
const CHANNEL_NAME = 'lazy-alpha-수신';
const snowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
const marker = id => `LAZY_OBSERVATION:${id}`;

function cardFor(row) {
  if (!row || row.source !== SOURCE || row.orderConnection !== false ||
      typeof row.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(row.id)) return null;
  const observedAt = row.observedAt || row.receivedAt;
  if (!Number.isFinite(Date.parse(observedAt))) return null;
  const inbox = row.observation === 'app-inbox';
  let item;
  try {
    if (inbox) item = validateAppNotification({ ...row, kind: 'app-notification' });
    else validate(row);
  } catch { return null; }
  const lines = row.text.split('\n').map(s => s.trim()).filter(s => s && s !== 'Lazy Alpha');
  // Reject title-only stock observations, including the incomplete 2026-10-20 PSK read.
  if (!inbox && lines.some(s => /·\s*(?:5M|15M|30M|1H|4H|1D|1W|1M)$/.test(s)) &&
      !lines.slice(1).some(s => !s.startsWith('봉 마감 기준') && !/·\s*(?:5M|15M|30M|1H|4H|1D|1W|1M)$/.test(s))) return null;
  if (!lines.length) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(observedAt)).map(p => [p.type, p.value]));
  // Dotted Korean short dates can render as nested numbered lists in Discord.
  const localTime = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} KST`;
  let description = lines.join('\n');
  if (item?.symbol) {
    const symbol = item.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parsed = new RegExp(`^(.+?)\\s*${symbol}\\s+(.+?)\\s+(5분봉|15분봉|30분봉|1시간봉|4시간봉|일봉|주봉|월봉)\\s+마감 기준$`).exec(item.content);
    const frame = { '5M': '5분봉', '15M': '15분봉', '30M': '30분봉', '1H': '1시간봉', '4H': '4시간봉', '1D': '일봉', '1W': '주봉', '1M': '월봉' }[item.timeframe];
    if (parsed && parsed[3] === frame) description = `${parsed[1].trim()} (${item.symbol})\n신호: ${parsed[2]}\n기준: ${frame} 마감`;
  }
  const message = {
    allowed_mentions: { parse: [] },
    nonce: BigInt('0x' + createHash('sha256').update(row.id).digest('hex').slice(0, 16)).toString(),
    enforce_nonce: true,
    embeds: [{
      title: 'Lazy Alpha 수집 기록 · 주문 미연결',
      color: 0x5865f2,
      description: description.slice(0, 3500),
      fields: [
        { name: '확인 경로', value: inbox ? '앱 알림 목록 — 과거 기록 포함' : 'macOS 알림 화면' },
        { name: '수집 시각 (한국 시간)', value: `\`${localTime}\`` },
        ...(item?.displayTime ? [{ name: '앱에 표시된 시간', value: `${item.displayTime} · 발송 시각으로 검증되지 않음` }] : []),
        { name: '주의', value: '알림 발송 시각은 미확인입니다. 새 매매 신호·주문 승인·체결을 뜻하지 않습니다.' },
      ],
      footer: { text: marker(row.id) },
    }],
  };
  if (inbox) message.embeds[0].url = row.url;
  return message;
}

function writeJson(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function discordApi(root, fetchImpl = fetch) {
  const env = parseEnv(fs.readFileSync(path.join(root, '.env.signal'), 'utf8'));
  const token = env.DISCORD_TOKEN_DRUCKENMILLER;
  if (!token) throw new Error('Discord bot token unavailable');
  return async (route, method = 'GET', body) => {
    if (!/^\/(?:users\/@me\/guilds|guilds\/\d+\/channels|channels\/\d+(?:\/messages(?:\/\d+)?(?:\?limit=100)?)?)$/.test(route)) throw new Error('Invalid Discord route');
    let response;
    try {
      response = await fetchImpl('https://discord.com/api/v10' + route, {
        method, headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error', signal: AbortSignal.timeout(10000),
      });
    } catch { throw new Error('Discord network request failed'); }
    if (!response.ok) {
      const error = new Error(`Discord HTTP ${response.status}`);
      error.status = response.status;
      if (response.status === 429) {
        let retry;
        try { retry = (await response.json()).retry_after; } catch { /* Use the header or default below. */ }
        const seconds = Number(retry ?? response.headers?.get('retry-after'));
        error.retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 30000;
      }
      throw error;
    }
    return response.json();
  };
}

class DiscordRelay {
  constructor(directory, api, config) {
    if (!snowflake(config.guildId) || !snowflake(config.channelId) || !Number.isFinite(Date.parse(config.enabledAt))) throw new Error('Invalid Discord target');
    this.directory = directory;
    this.api = api;
    this.config = config;
    this.file = path.join(directory, 'discord-delivery.json');
    this.deliveries = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
    this.busy = false;
    this.retryAt = 0;
    this.status = { state: 'configured', channelId: config.channelId };
  }
  async verifyTarget() {
    const channel = await this.api(`/channels/${this.config.channelId}`);
    if (channel.guild_id !== this.config.guildId || channel.name !== CHANNEL_NAME || channel.type !== 0) throw new Error('Discord target mismatch');
  }
  async refreshDeliveredCards() {
    if (this.busy || Date.now() < this.retryAt) return { edited: 0, deferred: true, retryAt: this.retryAt, ordersConnected: false };
    this.busy = true;
    let edited = 0;
    try {
      await this.verifyTarget();
      for (const name of ['notifications.jsonl', 'app-notifications.jsonl']) {
        const file = path.join(this.directory, name);
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          const receipt = this.deliveries[row.id], card = cardFor(row);
          if (receipt?.state !== 'sent' || !snowflake(receipt.messageId) || !card) continue;
          const cardDigest = createHash('sha256').update(JSON.stringify(card.embeds)).digest('hex');
          if (receipt.cardDigest === cardDigest) continue;
          const route = `/channels/${this.config.channelId}/messages/${receipt.messageId}`;
          let existing;
          try { existing = await this.api(route); }
          catch (error) { if (error.status === 404) continue; throw error; }
          if (!existing.embeds?.some(e => e.footer?.text === marker(row.id))) throw new Error('Discord receipt marker mismatch');
          await this.api(route, 'PATCH', { embeds: card.embeds, allowed_mentions: card.allowed_mentions });
          receipt.cardDigest = cardDigest;
          writeJson(this.file, this.deliveries);
          edited++;
        }
      }
      return { edited, ordersConnected: false };
    } catch (error) {
      if (error.status !== 429) throw error;
      this.retryAt = Date.now() + Math.max(30000, Number(error.retryAfterMs) || 0);
      return { edited, deferred: true, retryAt: this.retryAt, ordersConnected: false };
    } finally { this.busy = false; }
  }
  async send(row) {
    const card = cardFor(row);
    if (!card || this.deliveries[row.id]?.state === 'sent') return false;
    if (this.deliveries[row.id]?.state === 'sending') {
      // Recover an ambiguous POST without blindly reposting after a process crash.
      const recent = await this.api(`/channels/${this.config.channelId}/messages?limit=100`);
      const existing = recent.find(m => m.embeds?.some(e => e.footer?.text === marker(row.id)));
      if (existing) {
        this.deliveries[row.id] = { state: 'sent', messageId: existing.id };
        writeJson(this.file, this.deliveries);
        return false;
      }
      // shortcut: history beyond the last 100 messages needs manual reconciliation.
      this.status = { state: 'delivery-uncertain', recordId: row.id };
      return false;
    }
    this.deliveries[row.id] = { state: 'sending' };
    writeJson(this.file, this.deliveries);
    let result;
    try { result = await this.api(`/channels/${this.config.channelId}/messages`, 'POST', card); }
    catch (error) {
      // An explicit client rejection (including rate limiting) did not create a message.
      if (error.status >= 400 && error.status < 500) {
        this.deliveries[row.id] = { state: 'retry' };
        writeJson(this.file, this.deliveries);
      }
      throw error;
    }
    if (!snowflake(result.id)) throw new Error('Invalid Discord receipt');
    this.deliveries[row.id] = { state: 'sent', messageId: result.id };
    writeJson(this.file, this.deliveries);
    return true;
  }
  async flush() {
    if (this.busy || Date.now() < this.retryAt) return this.status;
    this.busy = true;
    try {
      await this.verifyTarget();
      this.status = { state: 'ready', channelId: this.config.channelId };
      for (const name of ['notifications.jsonl', 'app-notifications.jsonl']) {
        const file = path.join(this.directory, name);
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (Date.parse(row.observedAt || row.receivedAt) < Date.parse(this.config.enabledAt)) continue;
          await this.send(row);
        }
      }
    } catch (error) {
      this.status = { state: 'delivery-error', channelId: this.config.channelId };
      this.retryAt = Date.now() + Math.max(30000, Number(error.retryAfterMs) || 0);
    } finally { this.busy = false; }
    return this.status;
  }
}

function createRelay(root, directory) {
  const file = path.join(directory, 'discord-target.json');
  if (!fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.approved !== true) return null;
  return new DiscordRelay(directory, discordApi(root), config);
}

async function setup(root, apply = false) {
  const api = discordApi(root);
  const guilds = await api('/users/@me/guilds');
  if (guilds.length !== 1) throw new Error('Select exactly one Discord server before setup');
  const guild = guilds[0];
  const channels = await api(`/guilds/${guild.id}/channels`);
  const parents = channels.filter(c => c.name === '📚 투자기록' && c.type === 4);
  const matches = channels.filter(c => c.name === CHANNEL_NAME);
  if (parents.length !== 1 || matches.length > 1) throw new Error('Ambiguous Discord destination');
  let channel = matches[0];
  if (channel && (channel.type !== 0 || channel.parent_id !== parents[0].id)) throw new Error('Existing channel is in a different location');
  if (!apply) return { guild: guild.name, channel: CHANNEL_NAME, create: !channel };
  if (!channel) channel = await api(`/guilds/${guild.id}/channels`, 'POST', {
    name: CHANNEL_NAME, type: 0, parent_id: parents[0].id,
    permission_overwrites: parents[0].permission_overwrites || [],
    topic: 'Lazy Alpha 로컬 수집 기록 확인용 · 발생시각 미확인 · 주문 연결 없음',
  });
  const directory = path.join(root, '.runtime/lazy-notifications');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'discord-target.json');
  if (!fs.existsSync(file)) writeJson(file, { guildId: guild.id, channelId: channel.id, enabledAt: new Date().toISOString(), approved: false });
  else {
    const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (previous.guildId !== guild.id || previous.channelId !== channel.id) throw new Error('Saved Discord target mismatch');
  }
  return { guild: guild.name, channel: CHANNEL_NAME, url: `https://discord.com/channels/${guild.id}/${channel.id}` };
}

module.exports = { cardFor, DiscordRelay, createRelay, setup, discordApi };
if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const action = process.argv.includes('--refresh-cards')
    ? async () => {
      const relay = createRelay(root, path.join(root, '.runtime/lazy-notifications'));
      if (!relay) throw new Error('Discord relay not approved');
      return relay.refreshDeliveredCards();
    }
    : () => setup(root, process.argv.includes('--apply'));
  action()
    .then(result => console.log(JSON.stringify(result)))
    .catch(() => { console.error('Discord notification setup failed; no credentials logged.'); process.exitCode = 1; });
}
