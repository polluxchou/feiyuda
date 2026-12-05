/**
 * 长期记忆笔记的单元测试：轮次切分、解析容错、事实操作、注入段、删除联动与后台整理的指针推进。
 *
 * 跑法：node --experimental-strip-types --test src/host/memory-notes.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  FACTS_MAX,
  activeFacts,
  applyNotesUpdate,
  asksToRemember,
  createMemoryNotes,
  emptyNotes,
  notesAfterDeletion,
  notesSection,
  parseNotesUpdate,
  pendingRounds,
  type NoteMessage,
} from './memory-notes.ts';

/** 造 n 轮对话，ts 从 1 开始递增。 */
function rounds(n: number): NoteMessage[] {
  const out: NoteMessage[] = [];
  for (let i = 1; i <= n; i += 1) {
    out.push({ role: 'user', content: 'q' + i, ts: i }, { role: 'assistant', content: 'a' + i, ts: i });
  }
  return out;
}

const silent = { info: () => {}, warn: () => {}, error: () => {} };

describe('pendingRounds', () => {
  test('只取滑出窗口且未整理的轮次', () => {
    const r = pendingRounds(rounds(15), 10, 2);
    assert.deepEqual(
      r.map((x) => x.ts),
      [3, 4, 5],
    );
  });
  test('窗口为 0 时全部算滑出', () => {
    assert.equal(pendingRounds(rounds(3), 0, 0).length, 3);
  });
});

describe('parseNotesUpdate', () => {
  test('容忍 markdown 包裹，丢弃形状不对的单条操作', () => {
    const parsed = parseNotesUpdate(
      '```json\n{"summary":"s","ops":[{"op":"add","cat":"偏好","text":"喜歡貓"},{"op":"update","text":"缺 id"},{"op":"delete","id":2},{"op":"add","cat":"亂寫","text":"x"}]}\n```',
    );
    assert.ok(parsed);
    assert.equal(parsed.ops.length, 3);
    assert.deepEqual(parsed.ops[2], { op: 'add', cat: '其他', text: 'x' });
  });
  test('不是 JSON 或缺 summary → null', () => {
    assert.equal(parseNotesUpdate('好的我記住了'), null);
    assert.equal(parseNotesUpdate('{"ops":[]}'), null);
  });
});

describe('applyNotesUpdate', () => {
  test('add / update / delete，删除只标失效；重复 add 不再记', () => {
    let n = applyNotesUpdate(
      emptyNotes(0),
      {
        summary: 's1',
        ops: [
          { op: 'add', cat: '稱呼', text: '主人叫周六六' },
          { op: 'add', cat: '偏好', text: '主人喜歡貓' },
        ],
      },
      5,
      1,
    );
    n = applyNotesUpdate(
      n,
      {
        summary: 's2',
        ops: [
          { op: 'update', id: 1, text: '主人叫周六六，喜歡被叫六六' },
          { op: 'delete', id: 2 },
          { op: 'add', cat: '偏好', text: '主人叫周六六，喜歡被叫六六' },
          { op: 'delete', id: 99 },
        ],
      },
      3,
      2,
    );
    assert.equal(n.summary, 's2');
    assert.equal(n.coveredTs, 5, '指针不倒退');
    assert.deepEqual(
      activeFacts(n).map((f) => f.text),
      ['主人叫周六六，喜歡被叫六六'],
    );
    assert.equal(n.facts.find((f) => f.id === 2)?.invalidAt, 2);
  });
  test('有效事实超上限时最久未更新的先失效', () => {
    const ops = Array.from({ length: FACTS_MAX + 3 }, (_, i) => ({ op: 'add' as const, cat: '其他' as const, text: 'f' + i }));
    const n = applyNotesUpdate(emptyNotes(0), { summary: '', ops }, 1, 1);
    assert.equal(activeFacts(n).length, FACTS_MAX);
  });
});

describe('notesSection / 删除联动 / 记住', () => {
  test('空笔记不加段；whisper 模式不带摘要', () => {
    assert.equal(notesSection(emptyNotes()), '');
    const n = applyNotesUpdate(emptyNotes(0), { summary: '聊過直播', ops: [{ op: 'add', cat: '關注', text: '1MB.ERA' }] }, 1, 1);
    assert.match(notesSection(n), /【長期記憶】[\s\S]*關注：1MB\.ERA[\s\S]*更早的對話摘要：聊過直播/);
    assert.doesNotMatch(notesSection(n, 'whisper'), /摘要/);
  });
  test('清空 → drop；删到已整理轮次 → 重建；删新轮次 → 不变', () => {
    const n = { ...emptyNotes(0), coveredTs: 10 };
    assert.equal(notesAfterDeletion(n, undefined), 'drop');
    assert.equal((notesAfterDeletion(n, [3]) as { rebuild?: boolean }).rebuild, true);
    assert.equal(notesAfterDeletion(n, [11]), n);
  });
  test('删到「记住」时依据的窗口内轮次 → 重建', () => {
    const n = applyNotesUpdate({ ...emptyNotes(0), coveredTs: 10 }, { summary: '', ops: [{ op: 'add', cat: '偏好', text: '喝烏龍' }] }, 10, 1, 15);
    assert.equal(n.facts[0].fromTs, 15);
    assert.equal((notesAfterDeletion(n, [15]) as { rebuild?: boolean }).rebuild, true);
  });
  test('繁简「记住」都认得', () => {
    assert.ok(asksToRemember('幫我記住這個'));
    assert.ok(asksToRemember('别忘了明天看'));
    assert.ok(!asksToRemember('今天天氣如何'));
  });
});

describe('createMemoryNotes 后台整理', () => {
  const reply = '{"summary":"摘要","ops":[{"op":"add","cat":"偏好","text":"主人喜歡貓"}]}';

  test('攒够轮数才整理，分批推进指针并落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-notes-'));
    const path = join(dir, 'memory-notes.json');
    const calls: string[] = [];
    const store = createMemoryNotes({
      path,
      log: silent,
      generate: async (_s, u) => {
        calls.push(u);
        return reply;
      },
    });
    const job = { entry: 'main', petId: 'main', petName: '大肥魚', windowRounds: 10 };
    // 首次接入：笔记为空，有滑出的轮次就整理（25 滑出 → 分两批 20 + 5）
    store.scheduleUpdate({ ...job, readMessages: async () => rounds(35) });
    await store.whenIdle();
    assert.equal(calls.length, 2);
    const saved = JSON.parse(readFileSync(path, 'utf8')).main.main;
    assert.equal(saved.coveredTs, 25);
    assert.equal(saved.facts.length, 1, '同一条事实不重复记');
    // 只多滑出 2 轮：不到门槛，不调模型
    store.scheduleUpdate({ ...job, readMessages: async () => rounds(37) });
    await store.whenIdle();
    assert.equal(calls.length, 2);
    // 主人说「记住」：立刻整理，并把最近一轮带上
    store.scheduleUpdate({ ...job, force: true, readMessages: async () => rounds(37) });
    await store.whenIdle();
    assert.equal(calls.length, 3);
    assert.match(calls[2], /主人要求記住[\s\S]*q37/);
  });

  test('模型输出不合法 → 不推进指针、不写文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-notes-'));
    const path = join(dir, 'memory-notes.json');
    const store = createMemoryNotes({ path, log: silent, generate: async () => '我不會 JSON' });
    store.scheduleUpdate({ entry: 'main', petId: 'main', petName: 'p', windowRounds: 2, readMessages: async () => rounds(8) });
    await store.whenIdle();
    assert.equal(await store.read('main', 'main'), undefined);
  });

  test('整理期间历史被清空 → 结果作废', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-notes-'));
    const path = join(dir, 'memory-notes.json');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const store = createMemoryNotes({
      path,
      log: silent,
      generate: async () => {
        await gate;
        return reply;
      },
    });
    store.scheduleUpdate({ entry: 'main', petId: 'main', petName: 'p', windowRounds: 2, readMessages: async () => rounds(8) });
    await store.onHistoryDeleted('main', 'main', undefined);
    release();
    await store.whenIdle();
    assert.equal(await store.read('main', 'main'), undefined);
  });
});
