/**
 * 公会竞品问答工具与带工具对话循环的契约测试：全部用假 fetch，不联网、不需要真实帐号。
 *
 * 钉住：未登录不挂工具；令牌快过期先续期；401 续期重试一次；后台错误码转成可读原因；
 * 对话循环会执行工具、回填结果，最后一轮不再给工具。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGuildAskTool, guildTools } from './tools.ts';
import { readGuildSession, writeGuildSession, type GuildSessionFile } from './session.ts';
import { sdkToolChat, type AiTool } from '../ai-transport.ts';
import { DEFAULT_AI_SETTINGS, type StandaloneAiSettings } from '../ai-config.ts';

function home(session?: Partial<GuildSessionFile>): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-guild-'));
  mkdirSync(join(dir, 'dsh-pet'), { recursive: true });
  if (session) {
    writeGuildSession(dir, {
      apiBase: 'http://localhost:3100',
      supabaseUrl: 'https://sb.example',
      supabaseAnonKey: 'anon',
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      ...session,
    });
  }
  return dir;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const signal = new AbortController().signal;

test('未登录也挂工具，但只回「请先登录」，不发请求；登录态文件权限 0600', async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    return json(200, {});
  }) as typeof fetch;
  const tools = guildTools(home(), fetcher);
  assert.equal(tools.length, 1);
  assert.match(await tools[0].run({ question: 'q' }, signal), /guild:login/);
  assert.equal(calls, 0);
  const h = home({});
  assert.equal(guildTools(h).length, 1);
  assert.equal(statSync(join(h, 'dsh-pet', 'guild.json')).mode & 0o777, 0o600);
});

test('成功：带 Bearer 调问答接口，原样回答案', async () => {
  const seen: [string, RequestInit | undefined][] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    seen.push([url, init]);
    return json(200, { data: { answer: '本周涨粉最快的是 SAMPLE' }, error: null });
  }) as typeof fetch;
  const out = await createGuildAskTool(home({}), fetcher).run({ question: '这周谁涨粉最快？' }, signal);
  assert.equal(out, '本周涨粉最快的是 SAMPLE');
  assert.equal(seen[0][0], 'http://localhost:3100/api/competitors/ask');
  assert.equal((seen[0][1]?.headers as Record<string, string>).authorization, 'Bearer at-1');
  assert.deepEqual(JSON.parse(String(seen[0][1]?.body)), {
    messages: [{ role: 'user', content: '这周谁涨粉最快？' }],
    locale: 'zh',
  });
});

test('令牌快过期：先续期并落盘，再用新令牌提问', async () => {
  const h = home({ expiresAt: Math.floor(Date.now() / 1000) + 10 });
  const auths: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    if (url.includes('/auth/v1/token'))
      return json(200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    auths.push((init?.headers as Record<string, string>).authorization);
    return json(200, { data: { answer: 'ok' }, error: null });
  }) as typeof fetch;
  assert.equal(await createGuildAskTool(h, fetcher).run({ question: 'q' }, signal), 'ok');
  assert.deepEqual(auths, ['Bearer at-2']);
  assert.equal(readGuildSession(h)?.refreshToken, 'rt-2');
});

test('401：续期一次重试；续期也失败则提示重新登录', async () => {
  let asks = 0;
  const ok = (async (url: string) => {
    if (url.includes('/auth/v1/token'))
      return json(200, { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    return ++asks === 1 ? json(401, { data: null, error: 'unauthorized' }) : json(200, { data: { answer: 'ok' } });
  }) as typeof fetch;
  assert.equal(await createGuildAskTool(home({}), ok).run({ question: 'q' }, signal), 'ok');

  const dead = (async (url: string) =>
    url.includes('/auth/v1/token') ? json(400, { error: 'invalid_grant' }) : json(401, {})) as typeof fetch;
  assert.match(await createGuildAskTool(home({}), dead).run({ question: 'q' }, signal), /guild:login/);
});

test('错误码转成可读原因；缺参数与连不上都不抛', async () => {
  const forbidden = (async () => json(403, { data: null, error: 'forbidden' })) as typeof fetch;
  assert.match(await createGuildAskTool(home({}), forbidden).run({ question: 'q' }, signal), /没有竞品数据的权限/);
  assert.match(await createGuildAskTool(home({}), forbidden).run({}, signal), /缺少 question/);
  const down = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.match(await createGuildAskTool(home({}), down).run({ question: 'q' }, signal), /连不上公会后台/);
});

test('mustCall：@账号与竞品/直播词命中，闲聊不命中', () => {
  const tool = createGuildAskTool(home(), (async () => json(200, {})) as typeof fetch);
  assert.equal(tool.mustCall?.('@kittybell.jp 今天有开播吗？'), true);
  assert.equal(tool.mustCall?.('这周哪个竞品涨粉最快'), true);
  assert.equal(tool.mustCall?.('你今天心情怎么样？'), false);
  assert.equal(tool.mustCall?.('发邮件给 a@b'), false);
  assert.equal(tool.mustCall?.('邮箱是 me@gmail.com'), false);
});

test('对话循环：执行工具、回填结果，再产出正文', async () => {
  const settings = {
    ...DEFAULT_AI_SETTINGS,
    protocol: 'openai-compatible',
    baseUrl: 'https://llm.example/v1',
    apiKey: 'k',
    model: 'm',
  } as StandaloneAiSettings;
  const bodies: { messages: { role: string; content?: string }[]; tools?: unknown }[] = [];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const message =
      bodies.length === 1
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"question":"谁涨粉最快"}' } },
            ],
          }
        : { role: 'assistant', content: '主人，是 SAMPLE 哦' };
    return json(200, {
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, finish_reason: 'stop', message }],
    });
  }) as typeof fetch;
  const tool: AiTool = {
    name: 'echo',
    description: 'd',
    parameters: { type: 'object' },
    run: async (args) => `answer:${(args as { question: string }).question}`,
  };
  const called: string[] = [];
  const events = [];
  for await (const ev of sdkToolChat(
    settings,
    { system: 's', messages: [{ role: 'user', content: 'hi' }] },
    [tool],
    signal,
    fetcher,
    (n) => called.push(n),
  )) {
    events.push(ev);
  }
  assert.deepEqual(events, [{ text: '主人，是 SAMPLE 哦' }]);
  assert.deepEqual(called, ['echo']);
  assert.ok(bodies[0].tools);
  const toolMsg = bodies[1].messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg?.content, 'answer:谁涨粉最快');
});
