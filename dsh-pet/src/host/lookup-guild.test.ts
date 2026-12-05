/**
 * 公会后台竞品问答查询源：没登录不挂；@账号 / 繁简「开播」命中；问答结果原样交给对话层。
 *
 * 跑法：node --experimental-strip-types --test src/host/lookup-guild.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { guildLookupSource } from './lookup-guild.ts';

test('没登录不挂；登录后按竞品关键词命中，并把问答结果交回', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pet-guild-test-'));
  try {
    assert.equal(guildLookupSource(home), undefined);
    mkdirSync(join(home, 'dsh-pet'));
    writeFileSync(
      join(home, 'dsh-pet', 'guild.json'),
      JSON.stringify({
        apiBase: 'http://backend.test',
        supabaseUrl: 'http://supabase.test',
        supabaseAnonKey: 'anon',
        accessToken: 'tok',
        refreshToken: 'ref',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
    );
    const seen: Array<{ url: string; auth: string; body: string }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        auth: (init.headers as Record<string, string>).authorization,
        body: String(init.body),
      });
      return new Response(JSON.stringify({ data: { answer: '30 个直播间' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const source = guildLookupSource(home, fakeFetch);
    assert.ok(source);
    assert.equal(source.match('@kittybell.jp 今天有開播嗎'), true);
    assert.equal(source.match('今天心情怎么样'), false);
    assert.equal(source.ttlMs, 0);
    assert.equal(await source.fetch('现在监测了多少个直播间', new AbortController().signal), '30 个直播间');
    assert.equal(seen[0].url, 'http://backend.test/api/competitors/ask');
    assert.equal(seen[0].auth, 'Bearer tok');
    assert.match(seen[0].body, /现在监测了多少个直播间/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
