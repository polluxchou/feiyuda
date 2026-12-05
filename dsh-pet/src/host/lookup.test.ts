/**
 * 查询桥接的单元测试：配置解析、当场查到、查询中追问、追问上限后主动播报、失败如实说、缓存。
 *
 * 跑法：node --experimental-strip-types --test src/host/lookup.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createLookupTracker, formatLookupResult, lookupSourcesFromConfig, type LookupSource } from './lookup.ts';

/** 可手动放行的假查询源：resolve/reject 由测试控制。 */
function manualSource(id = 'live', keywords = ['开播']) {
  const calls: string[] = [];
  let resolveFn: (v: string) => void = () => {};
  let rejectFn: (e: Error) => void = () => {};
  const source: LookupSource = {
    id,
    name: '直播间数据',
    ttlMs: 60_000,
    match: (t) => keywords.some((k) => t.includes(k)),
    fetch: (q) => {
      calls.push(q);
      return new Promise<string>((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
    },
  };
  return { source, calls, resolve: (v: string) => resolveFn(v), reject: (e: Error) => rejectFn(e) };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe('lookupSourcesFromConfig', () => {
  test('不完整或坏正则的条目跳过并留痕，合法条目按关键词 / 正则命中', () => {
    const warns: string[] = [];
    const sources = lookupSourcesFromConfig(
      [
        { id: 'a', url: 'http://x/a', keywords: ['开播', ' 谁在播 '] },
        { id: 'b', url: 'http://x/b', pattern: '在线\\s*人数' },
        { id: 'c', url: 'ftp://x', keywords: ['x'] },
        { id: 'd', url: 'http://x/d', pattern: '(' },
        { id: 'e', url: 'http://x/e', keywords: ['y'], enabled: false },
        'junk',
      ],
      (m) => warns.push(m),
    );
    assert.deepEqual(
      sources.map((s) => s.id),
      ['a', 'b'],
    );
    assert.equal(warns.length, 2);
    assert.equal(sources[0].match('现在谁在播呀'), true);
    assert.equal(sources[1].match('在线 人数多少'), true);
    assert.equal(sources[0].match('今天吃什么'), false);
  });

  test('{{q}} 在 URL 里编码、在 body 里转义；带自定义头；非 2xx 只报状态码', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(url.includes('bad') ? 'nope' : '{"rooms": [1, 2]}', {
        status: url.includes('bad') ? 500 : 200,
      });
    }) as unknown as typeof fetch;
    const [get, post, bad] = lookupSourcesFromConfig(
      [
        { id: 'g', url: 'http://h/q?text={{q}}', keywords: ['k'], headers: { Authorization: 'Bearer t' } },
        { id: 'p', url: 'http://h/p', method: 'post', body: '{"q":"{{q}}"}', keywords: ['k'] },
        { id: 'x', url: 'http://h/bad?token=secret', keywords: ['k'] },
      ],
      () => {},
      fakeFetch,
    );
    const ac = new AbortController();
    assert.equal(await get.fetch('谁 "在" 播', ac.signal), '{"rooms":[1,2]}');
    assert.equal(seen[0].url, 'http://h/q?text=' + encodeURIComponent('谁 "在" 播'));
    assert.equal((seen[0].init.headers as Record<string, string>).Authorization, 'Bearer t');
    await post.fetch('a"b', ac.signal);
    assert.equal(seen[1].init.method, 'POST');
    assert.equal(seen[1].init.body, '{"q":"a\\"b"}');
    await assert.rejects(bad.fetch('k', ac.signal), (e: Error) => e.message === 'HTTP 500');
  });

  test('繁简互通：用户打繁体、配置写简体（或反过来）都能命中', () => {
    const [simp, trad] = lookupSourcesFromConfig([
      { id: 's', url: 'http://x/s', keywords: ['开播', '谁在播', '在线人数'] },
      { id: 't', url: 'http://x/t', keywords: ['開播'] },
    ]);
    for (const text of ['現在誰在播？', '誰開播了', '在線人數多少']) assert.equal(simp.match(text), true, text);
    assert.equal(trad.match('谁开播了'), true);
    assert.equal(simp.match('今天天氣好'), false);
  });

  test('结果过长截断', () => {
    assert.match(formatLookupResult('x'.repeat(3000)), /…（已截断）$/);
  });
});

describe('createLookupTracker', () => {
  test('没命中、也没有进行中的查询：不附加任何指令', async () => {
    const t = createLookupTracker();
    const plan = await t.prepare('p', '今天天气好', [manualSource().source]);
    assert.deepEqual(plan, { instruction: '', state: 'none' });
  });

  test('当场等得到：直接带结果回答，不追问', async () => {
    const m = manualSource();
    const t = createLookupTracker({ inlineWaitMs: 200 });
    const pending = t.prepare('p', '谁开播了', [m.source]);
    await tick(10);
    m.resolve('{"live":["小美"]}');
    const plan = await pending;
    assert.equal(plan.state, 'answered');
    assert.match(plan.instruction, /小美/);
    assert.match(plan.instruction, /谁开播了/);
    // 日期时刻成对照抄、口径提醒不省略：防止把「12-05 有采到」与「12-04 16:37」拼成「今天 16:37」
    assert.match(plan.instruction, /成对照抄/);
    assert.match(plan.instruction, /口径/);
    assert.equal(t.peek('p'), undefined);
  });

  test('查得慢：先追问两轮，第三轮改口「查到主动告诉你」，结果一到立刻主动播报', async () => {
    const m = manualSource();
    const ready: string[] = [];
    const t = createLookupTracker({
      inlineWaitMs: 5,
      maxBridgeRounds: 2,
      onReady: async (petId, job) => {
        ready.push(petId + ':' + job.result);
      },
    });
    const r1 = await t.prepare('p', '谁开播了', [m.source]);
    assert.equal(r1.state, 'bridging');
    // 查询中默认不追问：只有主人这句缺必要信息时才问（主人要求：答完不要再加一层追问）
    assert.match(r1.instruction, /默认不要追问/);
    assert.doesNotMatch(r1.instruction, /查询结果/);
    // 第二轮用户在回答追问，没有再提关键词：仍沿用同一个查询，不重复发请求
    const r2 = await t.prepare('p', '主要看人数', [m.source]);
    assert.equal(r2.state, 'bridging');
    const r3 = await t.prepare('p', '好的', [m.source]);
    assert.equal(r3.state, 'promised');
    assert.match(r3.instruction, /主动告诉/);
    assert.equal(m.calls.length, 1);
    m.resolve('3 个直播间在播');
    await tick(20);
    assert.deepEqual(ready, ['p:3 个直播间在播']);
    assert.equal(t.peek('p'), undefined);
  });

  test('追问一轮后结果到了、用户接着说话：在对话里交付，不再主动播报', async () => {
    const m = manualSource();
    const ready: string[] = [];
    const t = createLookupTracker({ inlineWaitMs: 5, pushAfterMs: 50, onReady: async (p) => void ready.push(p) });
    assert.equal((await t.prepare('p', '谁开播了', [m.source])).state, 'bridging');
    m.resolve('小美在播');
    await tick(5);
    const r2 = await t.prepare('p', '看人数就行', [m.source]);
    assert.equal(r2.state, 'answered');
    assert.match(r2.instruction, /小美在播/);
    await tick(80);
    assert.deepEqual(ready, []);
  });

  test('结果到了用户一直没说话：等 pushAfterMs 后主动播报', async () => {
    const m = manualSource();
    const ready: string[] = [];
    const t = createLookupTracker({ inlineWaitMs: 5, pushAfterMs: 40, onReady: async (p) => void ready.push(p) });
    await t.prepare('p', '谁开播了', [m.source]);
    m.resolve('ok');
    await tick(10);
    assert.deepEqual(ready, []);
    await tick(60);
    assert.deepEqual(ready, ['p']);
  });

  test('查询失败：如实说没查到，下一次同一问题重新查', async () => {
    const m = manualSource();
    const t = createLookupTracker({ inlineWaitMs: 50 });
    const pending = t.prepare('p', '谁开播了', [m.source]);
    await tick(5);
    m.reject(new Error('HTTP 502'));
    const plan = await pending;
    assert.equal(plan.state, 'failed');
    assert.match(plan.instruction, /没查到（HTTP 502）/);
    assert.match(plan.instruction, /不要编/);
    void t.prepare('p', '再看看谁开播了', [m.source]);
    await tick(1);
    assert.equal(m.calls.length, 2);
  });

  test('ttl 内再问同一个源：直接用缓存，不再发请求', async () => {
    const m = manualSource();
    const t = createLookupTracker({ inlineWaitMs: 50 });
    const first = t.prepare('p', '谁开播了', [m.source]);
    await tick(5);
    m.resolve('缓存结果');
    assert.equal((await first).state, 'answered');
    const again = await t.prepare('p', '刚才谁开播了来着', [m.source]);
    assert.equal(again.state, 'answered');
    assert.match(again.instruction, /缓存结果/);
    assert.equal(m.calls.length, 1);
  });
});
