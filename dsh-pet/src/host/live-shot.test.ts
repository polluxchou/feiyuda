/**
 * 直播间截图：Cookie 格式、直播间辨认、今天最新一张、今天没有就是 null；查询源把截图连同说明交回。
 *
 * 跑法：node --experimental-strip-types --test src/host/live-shot.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  buildCoLive,
  coLiveNote,
  guildCookieHeader,
  jstDateKey,
  latestShotToday,
  loadLiveRooms,
  matchRoom,
  resetLiveRoomCache,
  type LiveRoom,
} from './live-shot.ts';
import { guildLookupSource } from './lookup-guild.ts';
import { createLookupTracker } from './lookup.ts';

const session = {
  apiBase: 'http://backend.test',
  supabaseUrl: 'https://abcdef.supabase.co',
  supabaseAnonKey: 'anon',
  accessToken: 'tok',
  refreshToken: 'ref',
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

const rooms: LiveRoom[] = [
  { id: '11111111-1111-1111-1111-111111111111', handle: '1mb.dear', displayName: '1MB DEAR', parentId: null },
  { id: '22222222-2222-2222-2222-222222222222', handle: 'truecolor1003', displayName: 'TRUE COLOR🎨', parentId: null },
  { id: '33333333-3333-3333-3333-333333333333', handle: '1mb', displayName: '', parentId: null },
  { id: '44444444-4444-4444-4444-444444444444', handle: 'jp', displayName: 'JP', parentId: null },
];

test('Cookie 按 @supabase/ssr 的格式：sb-<ref>-auth-token=base64-…，内容可还原出令牌', () => {
  const header = guildCookieHeader(session);
  const m = /^sb-abcdef-auth-token=base64-(.+)$/.exec(header);
  assert.ok(m);
  const body = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  assert.equal(body.access_token, 'tok');
  assert.equal(body.refresh_token, 'ref');
});

test('超长会话拆块：.0 .1 …', () => {
  const header = guildCookieHeader({ ...session, accessToken: 'x'.repeat(5000) });
  assert.match(header, /^sb-abcdef-auth-token\.0=base64-/);
  assert.match(header, /; sb-abcdef-auth-token\.1=/);
});

test('辨认直播间：handle（带不带 @）、显示名（忽略大小写、空格、emoji）、id；取最长命中；短串不乱命中', () => {
  assert.equal(matchRoom('@1mb.dear 今天怎么样', rooms)?.handle, '1mb.dear');
  assert.equal(matchRoom('1mb dear 今天播得如何', rooms)?.handle, '1mb.dear');
  assert.equal(matchRoom('True Color 現在幾個人', rooms)?.handle, 'truecolor1003');
  assert.equal(matchRoom('1MB 今天呢', rooms)?.handle, '1mb');
  assert.equal(matchRoom('看看 22222222-2222-2222-2222-222222222222', rooms)?.handle, 'truecolor1003');
  assert.equal(matchRoom('jp 区今天谁在播', rooms), undefined);
  assert.equal(matchRoom('今天心情怎么样', rooms), undefined);
});

test('日本时间日期：UTC 15:30 已是日本的隔天', () => {
  assert.equal(jstDateKey(Date.parse('2026-12-05T15:30:00Z')), '2026-12-06');
  assert.equal(jstDateKey(Date.parse('2026-12-05T14:30:00Z')), '2026-12-05');
});

test('今天最新一张：带 Cookie 查截图库；只认今天（shot_on），取最晚的；没有就 null', async () => {
  const now = Date.parse('2026-12-05T08:00:00Z');
  const seen: Array<{ url: string; cookie: string }> = [];
  const shots = [
    { image_url: 'https://img.test/a.webp', shot_on: '2026-12-05', captured_at: '2026-12-05T06:00:00+00:00' },
    { image_url: 'https://img.test/b.webp', shot_on: '2026-12-05', captured_at: '2026-12-05T07:08:00+00:00' },
    { image_url: 'https://img.test/old.webp', shot_on: '2026-12-04', captured_at: '2026-12-04T23:00:00+00:00' },
  ];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, cookie: (init.headers as Record<string, string>).cookie });
    return new Response(JSON.stringify({ data: { shots } }), { status: 200 });
  }) as unknown as typeof fetch;
  const shot = await latestShotToday('https://mcn.test/', session, rooms[0], fakeFetch, undefined, now);
  assert.equal(shot?.imageUrl, 'https://img.test/b.webp');
  assert.equal(shot?.shotOn, '2026-12-05');
  const u = new URL(seen[0].url);
  assert.equal(u.origin + u.pathname, 'https://mcn.test/api/competitors/shots/search');
  assert.equal(u.searchParams.get('competitor'), rooms[0].id);
  assert.equal(u.searchParams.get('from'), '2026-12-05');
  assert.equal(u.searchParams.get('to'), '2026-12-05');
  assert.match(seen[0].cookie, /^sb-abcdef-auth-token=base64-/);

  shots.splice(0, 2);
  assert.equal(await latestShotToday('https://mcn.test', session, rooms[0], fakeFetch, undefined, now), null);
});

test('直播间清单：解析后缓存，过期前不再请求；HTTP 错误抛出且不含令牌', async () => {
  resetLiveRoomCache();
  let calls = 0;
  const ok = (async () => {
    calls++;
    return new Response(
      JSON.stringify({
        data: { competitors: [{ id: 'x1', handle: 'solulune.jp', display_name: 'Solulune🌙', parent_id: null }] },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const list = await loadLiveRooms('https://mcn.test', session, ok, undefined, 1000);
  assert.deepEqual(list, [{ id: 'x1', handle: 'solulune.jp', displayName: 'Solulune🌙', parentId: null }]);
  await loadLiveRooms('https://mcn.test', session, ok, undefined, 2000);
  assert.equal(calls, 1);

  resetLiveRoomCache();
  const denied = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(loadLiveRooms('https://mcn.test', session, denied), (e: Error) => {
    assert.match(e.message, /401/);
    assert.doesNotMatch(e.message, /tok/);
    return true;
  });
});

/** 造一个登录过的 DSH_HOME，返回路径。 */
function loggedInHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pet-shot-test-'));
  mkdirSync(join(home, 'dsh-pet'));
  writeFileSync(join(home, 'dsh-pet', 'guild.json'), JSON.stringify(session));
  return home;
}

/** 假后台：问答、清单、截图三个接口。 */
function fakeBackend(todayShots: unknown[]): typeof fetch {
  return (async (url: string) => {
    if (url.endsWith('/api/competitors/ask')) {
      return new Response(JSON.stringify({ data: { answer: '1MB DEAR 今天在线峰值 3200' } }), { status: 200 });
    }
    if (url.includes('/readings')) {
      return new Response(
        JSON.stringify({
          data: {
            capturedAt: null,
            rows: [
              {
                competitorId: rooms[0].id,
                handle: '1mb.dear',
                displayName: '1MB DEAR',
                source: 'sidebar',
                viewerCount: 800,
                viewerText: '800',
              },
              {
                competitorId: 'other',
                handle: 'solulune.jp',
                displayName: 'Solulune',
                source: 'sidebar',
                viewerCount: 1200,
                viewerText: '1.2K',
              },
            ],
          },
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/competitors/shots/search')) {
      return new Response(JSON.stringify({ data: { shots: todayShots } }), { status: 200 });
    }
    if (url.includes('/api/competitors?')) {
      return new Response(
        JSON.stringify({ data: { competitors: [{ id: rooms[0].id, handle: '1mb.dear', display_name: '1MB DEAR' }] } }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
}

test('查询源：问到直播间 → 答案 + 截图说明 + 图；今天没有截图 → 只有说明、没有图', async () => {
  resetLiveRoomCache();
  const home = loggedInHome();
  try {
    const today = jstDateKey(Date.now());
    const withShot = fakeBackend([
      {
        id: 'shot-1',
        competitor_id: rooms[0].id,
        image_url: 'https://img.test/now.webp',
        shot_on: today,
        captured_at: new Date().toISOString(),
      },
    ]);
    const source = guildLookupSource(home, withShot, { shotApiBase: 'https://mcn.test' });
    assert.ok(source);
    const out = await source.fetch('1MB DEAR 直播間今天怎麼樣', new AbortController().signal);
    assert.equal(typeof out, 'object');
    if (typeof out === 'string') return;
    assert.equal(out.image, 'https://img.test/now.webp');
    assert.match(out.text, /在线峰值 3200/);
    assert.match(out.text, /截图显示在你头顶/);
    // 同期人气：截图那一刻别家的人数一起交给模型
    assert.match(out.text, /\[同期人气\].*1MB DEAR 排第 2（共 2 个）/);
    assert.match(out.text, /1\. Solulune 1200 人/);
    // 清单已在缓存里：只说名字、没带关键词也会命中
    assert.equal(source.match('1mb dear 呢'), true);

    const noShot = guildLookupSource(home, fakeBackend([]), { shotApiBase: 'https://mcn.test' });
    const out2 = await noShot!.fetch('1MB DEAR 直播間今天怎麼樣', new AbortController().signal);
    assert.equal(typeof out2, 'object');
    if (typeof out2 === 'string') return;
    assert.equal(out2.image, undefined);
    assert.match(out2.text, /今天.*还没有截图/);

    // 认不出直播间：原样只回答案文本
    const out3 = await source.fetch('竞品这周谁涨粉最快', new AbortController().signal);
    assert.equal(out3, '1MB DEAR 今天在线峰值 3200');
  } finally {
    rmSync(home, { recursive: true, force: true });
    resetLiveRoomCache();
  }
});

test('查询桥接：查到的图带进本轮计划（answered）', async () => {
  const tracker = createLookupTracker({ inlineWaitMs: 200 });
  const plan = await tracker.prepare('main', '1mb.dear 开播了吗', [
    {
      id: 'guild',
      name: '公会后台竞品数据',
      ttlMs: 0,
      match: () => true,
      fetch: async () => ({ text: '在播', image: 'https://img.test/x.webp' }),
    },
  ]);
  assert.equal(plan.state, 'answered');
  assert.equal(plan.image, 'https://img.test/x.webp');
  assert.match(plan.instruction, /在播/);
  tracker.dispose();
});

test('同期名单：只比侧栏；本号不在侧栏退回房间内读数；并列同名次；读不出人数排末尾', () => {
  const r = (competitorId: string, source: 'current' | 'sidebar', viewerCount: number | null) => ({
    competitorId,
    label: competitorId.toUpperCase(),
    source,
    viewerCount,
    viewerText: viewerCount == null ? '?' : String(viewerCount),
  });
  const v = buildCoLive(
    [
      r('a', 'sidebar', 500),
      r('b', 'sidebar', 500),
      r('c', 'sidebar', null),
      r('self', 'current', 900),
      r('x', 'current', 99999),
    ],
    'self',
  );
  assert.deepEqual(
    v.rows.map((x) => [x.label, x.rank]),
    [
      ['SELF', 1],
      ['A', 2],
      ['B', 2],
      ['C', null],
    ],
  );
  assert.equal(v.selfRank, 1);
  assert.equal(v.selfFromCurrent, true);
  const note = coLiveNote(v, '本号', '21:05');
  assert.match(note, /21:05/);
  assert.match(note, /房间内读数/);
  assert.match(note, /不是现在的实时人数/);

  // 侧栏只有本号：没有可比对象，但要说同时段没见到别家
  const alone = buildCoLive([r('self', 'sidebar', 300)], 'self');
  assert.equal(alone.rows.length, 0);
  assert.match(coLiveNote(alone, '本号', ''), /没见到其他在播/);
  // 完全没有读数（自动巡检老图）：不说
  assert.equal(coLiveNote(buildCoLive([], 'self'), '本号', ''), '');
});
