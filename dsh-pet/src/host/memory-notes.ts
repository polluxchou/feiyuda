/**
 * 长期记忆笔记（内置实现的长期层）：把滑出原文窗口的对话滚动整理成「一段摘要 + 一张事实表」，
 * 每次对话以【長期記憶】段落带进 system 提示词。
 *
 * 分层：最近 chatMemoryRounds 轮原文照旧逐条带上（短期）；更早的轮次由一次后台模型调用
 * 扩写进摘要并更新事实（长期）。整理不在回复路径上，失败只记日志、不推进进度指针——
 * 下一次再试，不会出现「标成已整理却没写进去」的静默遗失。
 *
 * 设计参考（只借思路、自行实现，未复制代码与提示词原文）：
 * - langmem `summarize_messages`（MIT）：存「已整理到哪一轮」的指针 + 「在原摘要上扩写」的增量摘要；
 * - mem0 v1 记忆更新（Apache-2.0）：事实表交给模型逐条 add / update / delete，短整数 id 防止模型编造 id；
 * - Letta core memory（Apache-2.0）：常驻 system 的记忆块设字数上限；
 * - Graphiti（Apache-2.0）：删除的事实标记失效而不硬删，留可追溯；
 * - adoresever/graph-memory（MIT）：抽取结果不合法就整份丢弃，不挡主对话。
 *
 * 笔记存独立文件 `memory-notes.json`（结构 `{ <种类桶>: { <实例 id>: PetNotes } }`），
 * 不改 memory.json 的格式；用户可以直接打开改，改坏了按空笔记处理并记日志。
 *
 * @module dsh-pet/src/host/memory-notes
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { historyStampOf } from './time-context.ts';

/** 事实类别：固定一组，提示词与注入段按这个顺序列。 */
export const FACT_CATEGORIES = ['稱呼', '偏好', '約定', '待辦', '關注', '其他'] as const;
export type FactCategory = (typeof FACT_CATEGORIES)[number];

/** 一条长期事实。 */
export interface MemoryFact {
  /** 短整数 id：交给模型引用，比 UUID 不容易被编造。 */
  readonly id: number;
  readonly cat: FactCategory;
  readonly text: string;
  readonly created: number;
  readonly updated: number;
  /** 写下 / 最后改写这条事实时依据的那一轮的 ts：那一轮被删掉，笔记要重建（见 notesAfterDeletion）。 */
  readonly fromTs?: number;
  /** 失效时刻：被模型删除或被事实上限挤掉的条目留在文件里、不再注入。 */
  readonly invalidAt?: number;
}

/** 某只宠物的长期笔记。 */
export interface PetNotes {
  /** 更早对话的滚动摘要。 */
  readonly summary: string;
  /** 已整理进摘要的最后一轮的 ts；0 = 还没整理过。 */
  readonly coveredTs: number;
  readonly facts: readonly MemoryFact[];
  readonly nextId: number;
  /** 整理过的轮次被删掉了：下次整理前清空重建。 */
  readonly rebuild?: boolean;
  readonly updatedAt: number;
}

/** 笔记文件整体结构。 */
export type NotesFile = Record<string, Record<string, PetNotes>>;

/** 记忆里的消息（只用到这三个字段）。 */
export interface NoteMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly ts: number;
}

/** 一轮对话：同一 ts 的一问一答。 */
export interface NoteRound {
  readonly ts: number;
  readonly user: string;
  readonly assistant: string;
}

/** 摘要字数上限（字符）。 */
export const SUMMARY_MAX_CHARS = 500;
/** 有效事实条数上限：超过按最久未更新的先失效。 */
export const FACTS_MAX = 40;
/** 单条事实字数上限。 */
export const FACT_MAX_CHARS = 80;
/** 滑出窗口、尚未整理的轮数达到这个数才整理一次（每次一次后台调用）。 */
export const UPDATE_EVERY_ROUNDS = 4;
/** 一次整理最多喂多少轮：首次接入时历史很长，分批走。 */
export const UPDATE_BATCH_ROUNDS = 20;

/** 空笔记。 */
export function emptyNotes(now = Date.now()): PetNotes {
  return { summary: '', coveredTs: 0, facts: [], nextId: 1, updatedAt: now };
}

/** 消息按 ts 归成轮（一轮两条共享 ts）；缺了一侧的轮也保留，缺的那侧为空串。 */
export function groupRounds(messages: readonly NoteMessage[]): NoteRound[] {
  const rounds: Array<{ ts: number; user: string; assistant: string }> = [];
  for (const m of messages) {
    if (!m || typeof m.content !== 'string' || !Number.isFinite(m.ts)) continue;
    let last = rounds[rounds.length - 1];
    if (!last || last.ts !== m.ts) {
      last = { ts: m.ts, user: '', assistant: '' };
      rounds.push(last);
    }
    if (m.role === 'user') last.user = m.content;
    else if (m.role === 'assistant') last.assistant = m.content;
  }
  return rounds;
}

/**
 * 已滑出原文窗口、还没整理过的轮次（按时间正序）。
 *
 * @param messages - 这只宠物的完整记忆。
 * @param windowRounds - 原文窗口轮数（chatMemoryRounds）。
 * @param coveredTs - 已整理到的 ts。
 */
export function pendingRounds(messages: readonly NoteMessage[], windowRounds: number, coveredTs: number): NoteRound[] {
  const rounds = groupRounds(messages);
  const keep = Math.max(0, Math.floor(windowRounds));
  const outside = keep > 0 ? rounds.slice(0, Math.max(0, rounds.length - keep)) : rounds;
  return outside.filter((r) => r.ts > coveredTs);
}

/** 当前有效的事实。 */
export function activeFacts(notes: PetNotes): MemoryFact[] {
  return notes.facts.filter((f) => f.invalidAt === undefined);
}

/** 一轮对话渲染成提示词里的两行。 */
function roundText(round: NoteRound, petName: string, now: Date): string {
  const stamp = historyStampOf(round.ts, now);
  const head = stamp === '' ? '' : '[' + stamp + '] ';
  return head + '主人：' + round.user + '\n' + petName + '：' + round.assistant;
}

/** 整理任务的 system 提示词（固定）。 */
export const NOTES_SYSTEM_PROMPT = [
  '你是桌寵的記憶整理員，負責維護桌寵對主人的長期記憶。只輸出 JSON，不要任何解釋或 markdown。',
  '輸出格式：{"summary":"…","ops":[{"op":"add","cat":"類別","text":"…"},{"op":"update","id":3,"text":"…"},{"op":"delete","id":5}]}',
  '規則：',
  `1. summary：在「既有摘要」的基礎上，把「新滑出的對話」併進去，重寫成一段連貫的摘要，不超過 ${SUMMARY_MAX_CHARS} 字；舊內容可以壓縮，但重要的人名、決定、結論要留著。`,
  `2. ops：對照「既有事實」，只記長期有用的：主人和其他人的稱呼與身分、主人的偏好、雙方的約定、待辦、主人關注的帳號或直播間。類別只能是：${FACT_CATEGORIES.join('、')}。`,
  '3. 已有的事實不要重複 add；內容變了用 update（id 照抄既有事實的編號）；被主人否定或已經過時的用 delete。沒有要改的就給空陣列。',
  `4. 每條事實一句話、不超過 ${FACT_MAX_CHARS} 字，寫成可以單獨看懂的陳述（例如「主人叫周六六」「主人要我記住 1MB.ERA 這個帳號，隔天再查」）。`,
  '5. 括號裡的句子（例如「（查詢…的結果到了）」）是系統標註，不是主人說的話。數據查詢的具體數字是一次性的，不要記成事實。',
  '6. 用繁體中文書寫。',
].join('\n');

/**
 * 整理任務的 user 正文：既有摘要、既有事实、滑出的对话，以及（可选）只用来更新事实的最近一轮。
 *
 * @param notes - 现有笔记。
 * @param rounds - 本批滑出窗口的轮次（会并进摘要）。
 * @param recent - 还在窗口里、但主人明确要求记住的轮次（只更新事实、不进摘要）。
 * @param petName - 宠物名字（对话里它那一侧的称呼）。
 * @param now - 当前时刻。
 */
export function notesUpdateRequest(
  notes: PetNotes,
  rounds: readonly NoteRound[],
  recent: readonly NoteRound[],
  petName: string,
  now: Date,
): string {
  const facts = activeFacts(notes);
  const parts = [
    '既有摘要：' + (notes.summary === '' ? '（無）' : notes.summary),
    '既有事實：' +
      (facts.length === 0 ? '（無）' : '\n' + facts.map((f) => `#${f.id} [${f.cat}] ${f.text}`).join('\n')),
    '新滑出的對話：' +
      (rounds.length === 0 ? '（無）' : '\n' + rounds.map((r) => roundText(r, petName, now)).join('\n')),
  ];
  if (recent.length > 0) {
    parts.push(
      '最近的對話（主人要求記住，只用來更新事實，不要寫進摘要）：\n' +
        recent.map((r) => roundText(r, petName, now)).join('\n'),
    );
  }
  return parts.join('\n\n');
}

/** 模型给的一条事实操作。 */
export type NoteOp =
  | { op: 'add'; cat: FactCategory; text: string }
  | { op: 'update'; id: number; text: string; cat?: FactCategory }
  | { op: 'delete'; id: number };

/** 解析后的整理结果。 */
export interface NotesUpdate {
  readonly summary: string;
  readonly ops: readonly NoteOp[];
}

const isCategory = (v: unknown): v is FactCategory =>
  typeof v === 'string' && (FACT_CATEGORIES as readonly string[]).includes(v);

/**
 * 解析模型输出。整体不是合法 JSON、或 summary 不是字符串 → `null`（整份丢弃）；
 * 单条操作形状不对只丢那一条。
 */
export function parseNotesUpdate(text: string): NotesUpdate | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as { summary?: unknown; ops?: unknown };
  if (typeof body.summary !== 'string') return null;
  const ops: NoteOp[] = [];
  for (const item of Array.isArray(body.ops) ? body.ops : []) {
    const op = item as { op?: unknown; id?: unknown; cat?: unknown; text?: unknown } | null;
    if (!op || typeof op !== 'object') continue;
    const text_ = typeof op.text === 'string' ? op.text.trim() : '';
    const id = Number(op.id);
    if (op.op === 'add' && text_ !== '') {
      ops.push({ op: 'add', cat: isCategory(op.cat) ? op.cat : '其他', text: text_ });
    } else if (op.op === 'update' && Number.isInteger(id) && text_ !== '') {
      ops.push({ op: 'update', id, text: text_, ...(isCategory(op.cat) ? { cat: op.cat } : {}) });
    } else if (op.op === 'delete' && Number.isInteger(id)) {
      ops.push({ op: 'delete', id });
    }
  }
  return { summary: body.summary.trim(), ops };
}

/** 截到上限（按字符，不切半个代理对）。 */
function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/**
 * 把整理结果应用到笔记上（纯函数）。
 *
 * @param notes - 现有笔记。
 * @param update - 解析后的结果。
 * @param coveredTs - 本批整理到的 ts（没有滑出的轮次时传原值，指针不动）。
 * @param now - 当前时刻（毫秒）。
 * @param sourceTs - 本批依据的最后一轮 ts，记在新增 / 改写的事实上；缺省 = 不记。
 */
export function applyNotesUpdate(
  notes: PetNotes,
  update: NotesUpdate,
  coveredTs: number,
  now: number,
  sourceTs?: number,
): PetNotes {
  const from = sourceTs === undefined ? {} : { fromTs: sourceTs };
  const facts = new Map<number, MemoryFact>(notes.facts.map((f) => [f.id, f]));
  let nextId = notes.nextId;
  const seen = new Set(activeFacts(notes).map((f) => f.text));
  for (const op of update.ops) {
    if (op.op === 'add') {
      const text = clip(op.text, FACT_MAX_CHARS);
      if (seen.has(text)) continue; // 完全相同的不重复记
      seen.add(text);
      facts.set(nextId, { id: nextId, cat: op.cat, text, created: now, updated: now, ...from });
      nextId += 1;
      continue;
    }
    const old = facts.get(op.id);
    // 模型引用了不存在或已失效的 id：忽略这一条
    if (!old || old.invalidAt !== undefined) continue;
    if (op.op === 'update') {
      const text = clip(op.text, FACT_MAX_CHARS);
      facts.set(op.id, { ...old, text, cat: op.cat ?? old.cat, updated: now, ...from });
      seen.add(text);
    } else {
      facts.set(op.id, { ...old, invalidAt: now });
    }
  }
  // 有效事实超上限：最久未更新的先失效（留在文件里，不再注入）
  const active = [...facts.values()].filter((f) => f.invalidAt === undefined).sort((a, b) => a.updated - b.updated);
  for (const f of active.slice(0, Math.max(0, active.length - FACTS_MAX))) facts.set(f.id, { ...f, invalidAt: now });
  return {
    summary: clip(update.summary, SUMMARY_MAX_CHARS),
    coveredTs: Math.max(notes.coveredTs, coveredTs),
    facts: [...facts.values()].sort((a, b) => a.id - b.id),
    nextId,
    updatedAt: now,
  };
}

/**
 * 注入 system 的【長期記憶】段；笔记为空时返回空串（不加这一段）。
 *
 * @param notes - 笔记；缺省视为空。
 * @param mode - `chat` 带事实与摘要；`whisper` 只带事实，并提示偶尔提起就好。
 */
export function notesSection(notes: PetNotes | undefined, mode: 'chat' | 'whisper' = 'chat'): string {
  if (!notes) return '';
  const facts = activeFacts(notes);
  const summary = mode === 'chat' ? notes.summary : '';
  if (facts.length === 0 && summary === '') return '';
  const lines = [
    mode === 'chat'
      ? '【長期記憶】以下是你和主人更早聊過、真實發生過的事（對話記錄只帶了最近幾輪，更早的整理在這裡）。自然地運用，不要逐條背誦；主人問起以前的事，先查這裡再回答，就算你在最近的回覆裡說過「不記得」「沒聊過」，也以這裡為準並直接改口。只有主人自己最近說的話和這裡衝突時，才以主人最近說的為準。'
      : '【長期記憶】以下是你記得的關於主人的事，偶爾自然提起就好，不必每次都說。',
  ];
  for (const cat of FACT_CATEGORIES) {
    const group = facts.filter((f) => f.cat === cat);
    if (group.length > 0) lines.push(cat + '：' + group.map((f) => f.text).join('；'));
  }
  if (summary !== '') lines.push('更早的對話摘要：' + summary);
  return lines.join('\n');
}

/** 删除历史后笔记该怎么变：清空 → 整份删掉；删到已整理的轮次、或删到某条事实依据的那一轮
 *  （「记住」时从窗口内的轮次直接记下的）→ 标记重建；否则不变。 */
export function notesAfterDeletion(
  notes: PetNotes | undefined,
  removedTs: readonly number[] | undefined,
): PetNotes | undefined | 'drop' {
  if (!notes) return undefined;
  if (removedTs === undefined) return 'drop';
  const sources = new Set(activeFacts(notes).flatMap((f) => (f.fromTs === undefined ? [] : [f.fromTs])));
  return removedTs.some((ts) => ts <= notes.coveredTs || sources.has(ts)) ? { ...notes, rebuild: true } : notes;
}

/** 主人这句话是不是在要求记住什么：命中就立刻整理一次（不等滑出窗口）。 */
export function asksToRemember(text: string): boolean {
  return /記住|记住|別忘|别忘|記得|记得|記一下|记一下|記下|记下/.test(text);
}

/** 读校验：形状不对的宠物笔记按空处理。 */
function isPetNotes(v: unknown): v is PetNotes {
  const n = v as Partial<PetNotes> | null;
  return (
    !!n &&
    typeof n === 'object' &&
    typeof n.summary === 'string' &&
    typeof n.coveredTs === 'number' &&
    Array.isArray(n.facts) &&
    typeof n.nextId === 'number'
  );
}

/** 笔记存储与后台整理的依赖。 */
export interface MemoryNotesDeps {
  /** 笔记文件路径（`$DSH_HOME/dsh-pet/memory-notes.json`）。 */
  readonly path: string;
  readonly log: { info(m: string): void; warn(m: string): void; error(m: string): void };
  /** 跑一次整理：给 system 与正文，回模型原文；失败回 `undefined`。 */
  readonly generate: (system: string, userText: string) => Promise<string | undefined>;
}

/** 一次整理请求的参数。 */
export interface NotesUpdateJob {
  readonly entry: string;
  readonly petId: string;
  readonly petName: string;
  /** 这只宠物的完整记忆（整理开始时现读）。 */
  readonly readMessages: () => Promise<readonly NoteMessage[]>;
  readonly windowRounds: number;
  /** 主人要求记住：不等攒够轮数，最近一轮也拿去更新事实。 */
  readonly force?: boolean;
}

/** 创建笔记存储：读写串行，同一只宠物同一时间只跑一个整理。 */
export function createMemoryNotes(deps: MemoryNotesDeps) {
  const { path, log, generate } = deps;
  let queue: Promise<unknown> = Promise.resolve();
  const lock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  /** 正在整理的宠物；整理中又来请求就记一笔，跑完再补一次。 */
  const running = new Map<string, { again: boolean; force: boolean }>();
  let idle: Promise<void> = Promise.resolve();

  const readFileNotes = async (): Promise<NotesFile> => {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed as NotesFile;
    } catch (e) {
      log.error(`[dsh-pet] 長期記憶檔無法解析，按空筆記處理：${path}（${e instanceof Error ? e.message : String(e)}）`);
      return {};
    }
  };
  const writeFileNotes = async (data: NotesFile): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(data, null, 2), 'utf8');
  };

  /** 读某只宠物的笔记；没有或坏了 → `undefined`。 */
  const read = async (entry: string, petId: string): Promise<PetNotes | undefined> => {
    const data = await readFileNotes();
    const notes = data[entry]?.[petId];
    return isPetNotes(notes) ? notes : undefined;
  };

  /** 读改写一只宠物的笔记（串行）；`fn` 回 `'drop'` 删掉整只。 */
  const modify = (entry: string, petId: string, fn: (n: PetNotes | undefined) => PetNotes | undefined | 'drop') =>
    lock(async () => {
      const data = await readFileNotes();
      const old = data[entry]?.[petId];
      const next = fn(isPetNotes(old) ? old : undefined);
      if (next === undefined) return;
      if (next === 'drop') {
        if (data[entry]?.[petId] === undefined) return;
        delete data[entry][petId];
        if (Object.keys(data[entry]).length === 0) delete data[entry];
      } else {
        const bucket =
          data[entry] && typeof data[entry] === 'object' && !Array.isArray(data[entry]) ? data[entry] : (data[entry] = {});
        bucket[petId] = next;
      }
      await writeFileNotes(data);
    });

  /** 每只宠物的删除代数：整理开始时记下，写回前比对，变了说明期间删过历史，这次结果作废。 */
  const deletedEpoch = new Map<string, number>();

  /** 删历史后同步笔记。 */
  const onHistoryDeleted = (entry: string, petId: string, removedTs: readonly number[] | undefined) => {
    const key = entry + '/' + petId;
    deletedEpoch.set(key, (deletedEpoch.get(key) ?? 0) + 1);
    return modify(entry, petId, (n) => notesAfterDeletion(n, removedTs));
  };

  /** 整理一只宠物：分批把滑出窗口的轮次并进去；任何一批失败就停（指针停在成功的那批）。 */
  const runUpdate = async (job: NotesUpdateJob, force: boolean): Promise<void> => {
    const key = job.entry + '/' + job.petId;
    const epochAtStart = deletedEpoch.get(key) ?? 0;
    let notes = (await read(job.entry, job.petId)) ?? emptyNotes();
    if (notes.rebuild === true) {
      notes = emptyNotes();
      log.info(`[dsh-pet] 長期記憶重建 pet=${job.petId}（整理過的對話被刪除）`);
    }
    const messages = await job.readMessages();
    let pending = pendingRounds(messages, job.windowRounds, notes.coveredTs);
    const rebuilt = notes.coveredTs === 0 && notes.facts.length === 0 && notes.summary === '';
    if (!force && pending.length < UPDATE_EVERY_ROUNDS && !(rebuilt && pending.length > 0)) return;
    const all = groupRounds(messages);
    let recent = force && all.length > 0 ? [all[all.length - 1]] : [];
    let changed = false;
    while (pending.length > 0 || recent.length > 0) {
      const batch = pending.slice(0, UPDATE_BATCH_ROUNDS);
      const text = await generate(
        NOTES_SYSTEM_PROMPT,
        notesUpdateRequest(notes, batch, recent, job.petName, new Date()),
      );
      const parsed = text === undefined ? null : parseNotesUpdate(text);
      if (parsed === null) {
        log.warn(`[dsh-pet] 長期記憶整理失敗 pet=${job.petId}（${text === undefined ? '模型沒有回應' : '輸出不是合法 JSON'}），下次再試`);
        break;
      }
      const coveredTs = batch.length > 0 ? batch[batch.length - 1].ts : notes.coveredTs;
      const sourceTs = recent.length > 0 ? recent[recent.length - 1].ts : coveredTs;
      notes = applyNotesUpdate(notes, parsed, coveredTs, Date.now(), sourceTs);
      changed = true;
      pending = pending.slice(batch.length);
      recent = [];
    }
    if (!changed) return;
    const final = notes;
    let discarded = false;
    await modify(job.entry, job.petId, () => {
      // 整理期间历史被删过：这份结果可能含已删内容，作废；文件里留着删除时写下的状态（清空或重建标记）
      if ((deletedEpoch.get(key) ?? 0) !== epochAtStart) {
        discarded = true;
        return undefined;
      }
      return final;
    });
    if (discarded) {
      log.info(`[dsh-pet] 長期記憶整理期間歷史被刪除，這次結果作廢 pet=${job.petId}`);
      return;
    }
    log.info(
      `[dsh-pet] 長期記憶已更新 pet=${job.petId}，事實 ${activeFacts(final).length} 條，摘要 ${[...final.summary].length} 字`,
    );
  };

  /** 请求整理（不等待）：同一只宠物在跑就排一次补跑。 */
  const scheduleUpdate = (job: NotesUpdateJob): void => {
    const key = job.entry + '/' + job.petId;
    const state = running.get(key);
    if (state) {
      state.again = true;
      state.force ||= job.force === true;
      return;
    }
    const me = { again: false, force: false };
    running.set(key, me);
    const loop = async (force: boolean): Promise<void> => {
      try {
        await runUpdate(job, force);
      } catch (e) {
        log.warn(`[dsh-pet] 長期記憶整理出錯 pet=${job.petId}：${e instanceof Error ? e.message : String(e)}`);
      }
      if (me.again) {
        const againForce = me.force;
        me.again = false;
        me.force = false;
        return loop(againForce);
      }
      running.delete(key);
    };
    const done = loop(job.force === true);
    const prev = idle;
    idle = Promise.all([prev, done]).then(() => undefined);
  };

  return {
    read,
    onHistoryDeleted,
    scheduleUpdate,
    /** 等所有已排的整理跑完（测试用）。 */
    whenIdle: () => idle,
  };
}

export type MemoryNotes = ReturnType<typeof createMemoryNotes>;
