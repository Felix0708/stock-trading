'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cardFor, DiscordRelay, createRelay, discordApi } = require('../scripts/lazy-notification-discord.cjs');
const { SOURCE } = require('../scripts/lazy-notification-store.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-discord-test-'));
const row = { id: '6f11e285-5c5c-4042-9a78-530e6831d916', source: SOURCE,
  orderConnection: false, observation: 'observed', observedAt: '2026-10-20T06:33:28.689Z',
  text: 'Lazy Alpha\n피에스케이홀딩스 (031980) · 1D\nLazy Alpha\n💣 돌파 청산\n봉 마감 기준 · 모든 멤버 동일 · 투자 권유 아님' };
const config = { guildId: '111111111111111111', channelId: '222222222222222222', enabledAt: '2026-10-20T06:00:00Z' };
async function main() {
  fs.writeFileSync(path.join(dir, '.env.signal'), 'DISCORD_TOKEN_DRUCKENMILLER=test-only');
  const limitedApi = discordApi(dir, async () => ({ ok: false, status: 429, json: async () => ({ retry_after: 90 }) }));
  await assert.rejects(limitedApi(`/channels/${config.channelId}`), e => e.status === 429 && e.retryAfterMs === 90000);
  fs.writeFileSync(path.join(dir, 'discord-target.json'), JSON.stringify(config));
  assert.equal(createRelay('/no-credentials-here', dir), null, 'no credentials or network before approval');
  const card = cardFor(row);
  assert.equal(card.embeds.length, 1);
  assert.equal(card.enforce_nonce, true);
  assert.equal(card.allowed_mentions.parse.length, 0);
  assert.equal(JSON.stringify(card).includes('LAZY_SIGNAL_V1:'), false);
  assert.equal(card.embeds[0].fields[1].value, '`2026-10-20 15:33:28 KST`');
  assert.equal(cardFor({ ...row, observedAt: '2026-10-20T15:01:02Z' }).embeds[0].fields[1].value, '`2026-10-21 00:01:02 KST`');
  assert.equal(cardFor({ ...row, text: 'Lazy Alpha\n피에스케이홀딩스 (031980) · 4H\nLazy Alpha' }), null);
  assert.equal(cardFor({ ...row, orderConnection: true }), null);
  assert.equal(cardFor({ ...row, source: 'another.app' }), null);
  const app = { ...row, observation: 'app-inbox', text: 'PSK 돌파 청산 일봉 마감 기준 15:33',
    url: 'https://app.lazyalpha.io/s/KRX-031980?tf=1D&at=2026-10-20' };
  assert.match(cardFor(app).embeds[0].fields[0].value, /과거/);
  assert.equal(cardFor({ ...app, url: 'https://evil.test/' }), null);
  const ois = { ...app, text: '오이솔루션138080 셋업 형성 중 일봉 마감 기준 15:47', url: 'https://app.lazyalpha.io/s/KRX-138080?tf=1D&at=2026-10-21' };
  assert.equal(cardFor(ois).embeds[0].description, '오이솔루션 (138080)\n신호: 셋업 형성 중\n기준: 일봉 마감');
  assert.match(cardFor(ois).embeds[0].fields[2].value, /^15:47 · 발송 시각으로 검증되지 않음$/);
  assert.equal(cardFor({ ...ois, text: '구조가 다른 원문' }).embeds[0].description, '구조가 다른 원문');
  assert.equal(cardFor({ ...ois, url: ois.url.replace('1D', '4H') }).embeds[0].description, ois.text);
  let posts = 0, recent = [], targetName = 'lazy-alpha-수신';
  const api = async (route, method, body) => {
    if (method === 'POST') {
      posts++;
      assert.equal(route, `/channels/${config.channelId}/messages`);
      assert.equal(body.allowed_mentions.parse.length, 0);
      return { id: '333333333333333333' };
    }
    if (route.includes('?limit=')) return recent;
    return { guild_id: config.guildId, name: targetName, type: 0 };
  };
  fs.writeFileSync(path.join(dir, 'notifications.jsonl'), [
    JSON.stringify({ ...row, id: '00000000-0000-0000-0000-000000000001', observedAt: '2026-10-19T00:00:00Z' }),
    JSON.stringify(row), JSON.stringify({ ...row, id: '00000000-0000-0000-0000-000000000002', text: 'Lazy Alpha\nPSK · 4H\nLazy Alpha' }),
  ].join('\n'));
  const relay = new DiscordRelay(dir, api, config);
  await relay.flush();
  assert.equal(posts, 1, 'no historical flood or incomplete signal');
  await new DiscordRelay(dir, api, config).flush();
  assert.equal(posts, 1, 'restart dedup');
  targetName = '주문채널';
  assert.equal((await new DiscordRelay(dir, api, config).flush()).state, 'delivery-error');
  assert.equal(posts, 1, 'target must stay observation-only');
  targetName = 'lazy-alpha-수신';
  const receiptPath = path.join(dir, 'discord-delivery.json');
  fs.writeFileSync(receiptPath, JSON.stringify({ [row.id]: { state: 'sending' } }));
  recent = [{ id: '333333333333333333', embeds: card.embeds }];
  await new DiscordRelay(dir, api, config).flush();
  assert.equal(posts, 1, 'recover uncertain POST by finding its receipt');
  fs.writeFileSync(receiptPath, JSON.stringify({ [row.id]: { state: 'sending' } }));
  recent = [];
  assert.equal((await new DiscordRelay(dir, api, config).flush()).state, 'delivery-uncertain');
  assert.equal(posts, 1, 'never blindly replay an uncertain POST');
  fs.writeFileSync(receiptPath, '{}');
  const throttled = new DiscordRelay(dir, async (route, method, body) => {
    if (method === 'POST') throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 90000 });
    return api(route, method, body);
  }, config);
  assert.equal((await throttled.flush()).state, 'delivery-error');
  assert.ok(throttled.retryAt >= Date.now() + 89000, 'respect server wait longer than the old 30-second delay');
  const retryAt = throttled.retryAt;
  await throttled.flush();
  assert.equal(throttled.retryAt, retryAt, 'do not retry during the cooldown');
  assert.equal(JSON.parse(fs.readFileSync(receiptPath, 'utf8'))[row.id].state, 'retry');
  await new DiscordRelay(dir, api, config).flush();
  assert.equal(posts, 2, 'explicit rejection can retry');
  let patches = 0;
  const editor = new DiscordRelay(dir, async (route, method, body) => {
    if (method === 'PATCH') { patches++; assert.equal(body.nonce, undefined); assert.equal(body.embeds[0].fields[1].value, '`2026-10-20 15:33:28 KST`'); return {}; }
    if (route.includes('/messages/')) return { embeds: card.embeds };
    return api(route, method, body);
  }, config);
  assert.deepEqual(await editor.refreshDeliveredCards(), { edited: 1, ordersConnected: false });
  assert.equal(patches, 1);
  assert.deepEqual(await editor.refreshDeliveredCards(), { edited: 0, ordersConnected: false });
  assert.equal(patches, 1, 'already formatted cards are not patched again');
  assert.equal(posts, 2, 'format repair edits existing cards, never reposts');
  fs.writeFileSync(receiptPath, JSON.stringify({ [row.id]: { state: 'sent', messageId: '333333333333333333' } }));
  const mismatch = new DiscordRelay(dir, async route => route.includes('/messages/') ? { embeds: [] } : api(route), config);
  await assert.rejects(mismatch.refreshDeliveredCards(), /marker mismatch/);
  const delayedEditor = new DiscordRelay(dir, async () => { throw Object.assign(new Error('rate limited'), { status: 429, retryAfterMs: 120000 }); }, config);
  const deferred = await delayedEditor.refreshDeliveredCards();
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.edited, 0);
  assert.ok(deferred.retryAt >= Date.now() + 119000);
  console.log('PASS: Discord cards, no trading envelope, incomplete/body filter, safe destination, cutoff, persisted dedup and ambiguous delivery');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => fs.rmSync(dir, { recursive: true }));
