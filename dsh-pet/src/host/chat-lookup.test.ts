/**
 * 对话 × 查询桥接的接线测试：走真实 chatWithPet（临时目录落盘、假 LLM 流、假 fetch）。
 *
 * 钉住：查询中那一轮模型拿到的是「追问」指令且不落记忆；结果到了下一轮带进请求；
 * 承诺「主动告诉你」之后结果一到就自己冒泡、写气泡并记一轮；语音预热只等配置的时长。
 *
 * 跑法：node --experimental-strip-types --test src/host/chat-lookup.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { createChatMemory, type ChatMemoryInput } from './plugin/chat-memory.ts';
import type { ConfigPaths } from './config.ts';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function workspace(main: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-lookup-test-'));
  const configPaths: ConfigPaths = {
    defaultFile: fileURLToPath(new URL('../../assets/config.jsonc', import.meta.url)),
    userFile: join(dir, 'main-config.jsonc'),
    petDir: join(dir, 'pet'),
  };
  writeFileSync(configPaths.userFile, JSON.stringify(main));
  return { dir, configPaths, userRoot: join(dir, 'user') };
}

/** 假 LLM：每次请求把最后一条 user 文本收进 prompts，回一句固定话。 */
function fakeCtx(prompts: string[]): unknown {
  return {
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    llm: {
      stream: (options: { messages: Array<{ content: Array<{ type: string; text?: string }> }> }) => {
        const last = options.messages[options.messages.length - 1];
        prompts.push(last.content.map((c) => c.text ?? '').join(''));
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '回复' + prompts.length };
        })();
      },
    },
  };
}

/** 可手动放行的假 fetch。 */
function manualFetch() {
  let release: (body: string) => void = () => {};
  let calls = 0;
  const impl = (async () => {
    calls += 1;
    const body = await new Promise<string>((r) => (release = r));
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { impl, release: (b: string) => release(b), calls: () => calls };
}

const LOOKUPS = [{ id: 'live', name: '直播间数据', url: 'http://127.0.0.1:1/live?q={{q}}', keywords: ['开播'] }];

describe('chatWithPet × 查询桥接', () => {
  test('查询中先追问（指令不落记忆）→ 结果到了下一轮带着结果回答', async () => {
    const ws = workspace({ lookups: LOOKUPS, lookupInlineWaitMs: 5, lookupPushAfterMs: 60_000 });
    const prompts: string[] = [];
    const writes: string[] = [];
    const f = manualFetch();
    const memory = createChatMemory({
      ctx: fakeCtx(prompts),
      configPaths: ws.configPaths,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      memeDirsFor: () => [],
      playback: { create: () => ({ playbackId: 'pb' }) },
      state: { writePet: (_p: string, leaf: string) => writes.push(leaf) },
      userRoot: ws.userRoot,
      lookupFetch: f.impl,
    } as unknown as ChatMemoryInput);
    try {
      const r1 = await memory.chatWithPet('main', '现在谁开播了？');
      assert.equal(r1.ok, true);
      assert.match(prompts[0], /^现在谁开播了？/);
      assert.match(prompts[0], /\[查询中·直播间数据\]/);
      f.release('{"live":["小美"]}');
      await tick(10);
      await memory.chatWithPet('main', '主要看人数');
      assert.match(prompts[1], /\[查询结果·直播间数据/);
      assert.match(prompts[1], /小美/);
      assert.equal(f.calls(), 1);
      const mem = JSON.parse(readFileSync(join(ws.userRoot, 'memory.json'), 'utf8')) as Record<
        string,
        Record<string, { messages: Array<{ role: string; content: string }> }>
      >;
      const users = Object.values(mem)
        .flatMap((b) => Object.values(b))
        .flatMap((x) => x.messages)
        .filter((m) => m.role === 'user')
        .map((m) => m.content);
      // 记忆里只有用户原话，查询指令不落盘
      assert.deepEqual(users, ['现在谁开播了？', '主要看人数']);
      assert.deepEqual(writes, ['say', 'say']);
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  });

  test('追问到上限后承诺主动告知：结果一到自己冒泡，并记成一轮', async () => {
    const ws = workspace({ lookups: LOOKUPS, lookupInlineWaitMs: 5, lookupBridgeRounds: 1 });
    const prompts: string[] = [];
    const writes: string[] = [];
    const f = manualFetch();
    const memory = createChatMemory({
      ctx: fakeCtx(prompts),
      configPaths: ws.configPaths,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      memeDirsFor: () => [],
      playback: { create: () => ({ playbackId: 'pb' }) },
      state: { writePet: (_p: string, leaf: string) => writes.push(leaf) },
      userRoot: ws.userRoot,
      lookupFetch: f.impl,
    } as unknown as ChatMemoryInput);
    try {
      await memory.chatWithPet('main', '谁开播了');
      await memory.chatWithPet('main', '嗯');
      assert.match(prompts[1], /主动告诉/);
      f.release('小美在播');
      await tick(50);
      assert.equal(prompts.length, 3);
      assert.match(prompts[2], /有结果了/);
      assert.match(prompts[2], /小美在播/);
      assert.deepEqual(writes, ['say', 'say', 'say']);
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  });

  test('语音预热只等 chatVoiceWaitMs：慢语音不再拖住气泡', async () => {
    const ws = workspace({ voiceEnabled: true, chatVoiceWaitMs: 30 });
    const prompts: string[] = [];
    const memory = createChatMemory({
      ctx: fakeCtx(prompts),
      configPaths: ws.configPaths,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      memeDirsFor: () => [],
      playback: { create: () => ({ playbackId: 'pb' }) },
      state: { writePet: () => {} },
      userRoot: ws.userRoot,
      prewarmVoice: () => new Promise<void>((r) => setTimeout(r, 2000)),
    } as unknown as ChatMemoryInput);
    try {
      const t0 = Date.now();
      await memory.chatWithPet('main', '在吗');
      assert.ok(Date.now() - t0 < 1000, '气泡没有等完 2s 的语音');
    } finally {
      rmSync(ws.dir, { recursive: true, force: true });
    }
  });
});
