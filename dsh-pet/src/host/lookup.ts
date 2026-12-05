/**
 * 查询桥接：对话里需要「去外面查」的内容（例如直播间开播数据），不让用户干等。
 *
 * 做法：用户这句话命中某个查询源的关键词 → 立刻在后台发起查询，只短暂等一下（inlineWaitMs）；
 * 查得快就直接带着结果回答；查得慢就给模型一段「查询中」指令——先自然接话并追问一个能让答案更准的问题，
 * 最多追问 maxBridgeRounds 轮，之后改成「查到了我主动告诉你」。结果在下一轮注入上下文，
 * 或在用户一段时间没再说话时由调用方主动冒泡（onReady）。
 *
 * 不负责：生成回复、写气泡与记忆（归 ./plugin/chat-memory）。
 * 始终成立：查询失败或超时如实告诉模型「没查到」，不让模型编数字；同一只宠物同时只有一个查询在跑。
 * @module dsh-pet/src/host/lookup
 */

/** 一个查询源：怎么判断该查它、怎么查。 */
export interface LookupSource {
  /** 唯一 id（配置里写的）。 */
  readonly id: string;
  /** 给模型与日志看的名字，例如「直播间开播数据」。 */
  readonly name: string;
  /** 这句话是否需要查它（关键词 / 正则，纯本地判断，不调模型，不增加延迟）。 */
  match(text: string): boolean;
  /** 发起查询，返回给模型看的结果文本（已截断）；可顺带一张要显示给主人看的图（http(s) 地址）。 */
  fetch(query: string, signal: AbortSignal): Promise<string | LookupOutcome>;
  /** 结果缓存多久（ms）：期间同一源再被问到直接用缓存。 */
  readonly ttlMs: number;
}

/** 查询结果：文本给模型看，image 是要随回复显示在气泡里的图（例如直播间截图）。 */
export interface LookupOutcome {
  readonly text: string;
  readonly image?: string;
}

/** 配置里的一条查询源（main.lookups[]）。 */
interface LookupSourceConfig {
  id?: unknown;
  name?: unknown;
  keywords?: unknown;
  pattern?: unknown;
  url?: unknown;
  method?: unknown;
  headers?: unknown;
  body?: unknown;
  timeoutMs?: unknown;
  ttlSec?: unknown;
  enabled?: unknown;
}

/**
 * 常用繁体字 → 简体（成对排列）。关键词命中前两边都过一遍：用户打繁体、配置写简体（或反过来）都能命中。
 * 只收查询场景的常用字，不追求完整转换；漏掉的字可以在 keywords 里繁简各写一份。
 */
const TRAD_TO_SIMP_PAIRS =
  '誰谁開开線线數数據据間间場场觀观眾众禮礼單单點点讚赞時时長长號号們们現现當当麼么個个幾几雙双這这實实況况態态變变狀状業业績绩額额銷销貨货訂订統统計计錢钱塊块萬万億亿嗎吗還还沒没該该見见聽听說说話话請请問问題题給给讓让從从後后來来會会對对與与樣样東东車车頭头員员戶户帳账歷历錄录網网頁页機机設设熱热門门漲涨絲丝關关註注評评論论轉转發发帶带鐘钟週周歲岁紅红綠绿藍蓝黃黄戰战隊队團团區区優优價价檔档輪轮準准確确認认識识劃划圖图書书讀读寫写學学習习標标筆笔記记憶忆聯联繫系結结總总匯汇報报師师雲云體体驗验齊齐離离麥麦聲声愛爱獎奖勵励贈赠節节盤盘夠够視视頻频賬账戲戏閱阅贊赞衝冲榮荣擊击傳传廣广滿满氣气溫温風风陽阳';
const TRAD_TO_SIMP = new Map<string, string>();
for (let i = 0; i + 1 < TRAD_TO_SIMP_PAIRS.length; i += 2) {
  TRAD_TO_SIMP.set(TRAD_TO_SIMP_PAIRS[i], TRAD_TO_SIMP_PAIRS[i + 1]);
}

/** 关键词比对用的归一：小写 + 常用繁体转简体。 */
export function normalizeForMatch(text: string): string {
  let out = '';
  for (const ch of text.toLowerCase()) out += TRAD_TO_SIMP.get(ch) ?? ch;
  return out;
}

/** 给模型的结果文本上限（字符）：太长既慢又贵，模型也读不全。 */
const RESULT_MAX_CHARS = 1500;
/** 单次查询默认超时（ms）。 */
const DEFAULT_TIMEOUT_MS = 20_000;

/** 把任意响应收成一段给模型看的文本：JSON 压成一行，超长截断并标注。 */
export function formatLookupResult(raw: string): string {
  let text = raw.trim();
  try {
    text = JSON.stringify(JSON.parse(text));
  } catch {
    /* 不是 JSON 就按纯文本 */
  }
  return text.length > RESULT_MAX_CHARS ? text.slice(0, RESULT_MAX_CHARS) + '…（已截断）' : text;
}

/** `{{q}}` 占位符替换成用户原话（URL 里做编码，body 里做 JSON 字符串转义）。 */
function fill(template: string, query: string, mode: 'url' | 'json'): string {
  const value = mode === 'url' ? encodeURIComponent(query) : JSON.stringify(query).slice(1, -1);
  return template.split('{{q}}').join(value);
}

/**
 * 从配置读出 HTTP 查询源；形状不对的条目跳过（并经 warn 留痕），不让一条坏配置拖垮对话。
 *
 * @param raw - `main.lookups` 原值。
 * @param warn - 日志口。
 * @param fetchImpl - 测试可注入；缺省用全局 fetch。
 */
export function lookupSourcesFromConfig(
  raw: unknown,
  warn: (message: string) => void = () => {},
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): LookupSource[] {
  if (!Array.isArray(raw)) return [];
  const out: LookupSource[] = [];
  for (const item of raw as LookupSourceConfig[]) {
    if (!item || typeof item !== 'object' || item.enabled === false) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const keywords = Array.isArray(item.keywords)
      ? item.keywords.filter((k): k is string => typeof k === 'string' && k.trim() !== '').map((k) => k.trim())
      : [];
    let pattern: RegExp | undefined;
    if (typeof item.pattern === 'string' && item.pattern !== '') {
      try {
        pattern = new RegExp(item.pattern, 'i');
      } catch {
        warn(`[dsh-pet] 查询源 ${id || '?'} 的 pattern 不是合法正则，已忽略该条`);
        continue;
      }
    }
    if (!id || !/^https?:\/\//.test(url) || (keywords.length === 0 && !pattern)) {
      warn(`[dsh-pet] 查询源配置不完整（需要 id、http(s) url、keywords 或 pattern），已忽略：${id || '?'}`);
      continue;
    }
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : id;
    const method = typeof item.method === 'string' && item.method.toUpperCase() === 'POST' ? 'POST' : 'GET';
    const headers: Record<string, string> = {};
    if (item.headers && typeof item.headers === 'object') {
      for (const [k, v] of Object.entries(item.headers as Record<string, unknown>)) {
        if (typeof v === 'string') headers[k] = v;
      }
    }
    const body = typeof item.body === 'string' ? item.body : undefined;
    const timeoutMs = Number(item.timeoutMs) > 0 ? Number(item.timeoutMs) : DEFAULT_TIMEOUT_MS;
    const ttlMs = Number(item.ttlSec) >= 0 && item.ttlSec !== undefined ? Number(item.ttlSec) * 1000 : 60_000;
    const lowered = keywords.map(normalizeForMatch);
    out.push({
      id,
      name,
      ttlMs,
      match: (text) => {
        const t = normalizeForMatch(text);
        return lowered.some((k) => t.includes(k)) || (pattern !== undefined && (pattern.test(text) || pattern.test(t)));
      },
      fetch: async (query, signal) => {
        const res = await fetchImpl(fill(url, query, 'url'), {
          method,
          headers:
            body !== undefined && !('content-type' in lowerKeys(headers))
              ? { 'content-type': 'application/json', ...headers }
              : headers,
          ...(method === 'POST' && body !== undefined ? { body: fill(body, query, 'json') } : {}),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        // 错误文案只带状态码，不带 URL 与响应体（URL 里可能有 token）
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return formatLookupResult(await res.text());
      },
    });
  }
  return out;
}

/** 小写键名集合（判断用户是否自己写了 content-type）。 */
function lowerKeys(headers: Record<string, string>): Record<string, true> {
  const out: Record<string, true> = {};
  for (const k of Object.keys(headers)) out[k.toLowerCase()] = true;
  return out;
}

/** 一个进行中或已完成的查询。 */
export interface LookupJob {
  readonly source: LookupSource;
  /** 触发查询的那句用户原话。 */
  readonly question: string;
  readonly startedAt: number;
  status: 'pending' | 'done' | 'failed';
  result?: string;
  /** 随结果一起显示的图（http(s) 地址）。 */
  image?: string;
  error?: string;
  finishedAt?: number;
  /** 查询期间已经用「接话 + 追问」顶过几轮。 */
  bridged: number;
  /** 最后一次有用户消息进来的时间（主动冒泡据此判断用户是不是已经不说话了）。 */
  lastTurnAt: number;
}

/** 这一轮要附给模型的查询指令；空串 = 这一轮与查询无关。 */
export interface LookupPlan {
  readonly instruction: string;
  /** 本轮状态，供日志与测试断言。 */
  readonly state: 'none' | 'answered' | 'bridging' | 'promised' | 'failed';
  readonly sourceId?: string;
  /** 查到了且带图：本轮回复要连图一起显示。 */
  readonly image?: string;
}

/** 查询桥接的可调参数。 */
export interface LookupTrackerOptions {
  /** 命中后最多当场等结果多久（ms）：在这之内查到就直接回答，不必追问。 */
  readonly inlineWaitMs?: number;
  /** 查询期间最多追问几轮，之后改为「查到主动告诉你」。 */
  readonly maxBridgeRounds?: number;
  /** 结果到了、用户多久没再说话就主动冒泡（ms）。 */
  readonly pushAfterMs?: number;
  /** 结果到了要主动告诉用户时调用（调用方负责生成与写气泡）；返回后该查询视为已交付。 */
  readonly onReady?: (petId: string, job: LookupJob) => Promise<void>;
  readonly log?: (level: 'info' | 'warn', message: string) => void;
  readonly now?: () => number;
}

/** 时间戳 → 「HH:MM」（本地时区）。 */
function hhmm(ms: number): string {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/** 把结果写成给模型的指令段（下一轮回答 / 主动冒泡共用）。 */
export function resultInstruction(job: LookupJob): string {
  if (job.status === 'failed') {
    return (
      `\n\n[查询结果·${job.source.name}] 这次没查到（${job.error ?? '查询失败'}）。` +
      `主人原本问的是：「${job.question}」。老实告诉主人没查到、可以稍后再问，不要编任何数字或结论。`
    );
  }
  return (
    `\n\n[查询结果·${job.source.name}·数据时间 ${hhmm(job.finishedAt ?? Date.now())}]\n${job.result ?? ''}\n` +
    `主人原本问的是：「${job.question}」，期间你们聊到的补充条件也要考虑进去。` +
    '用合作经纪人跟主人对接的口吻回答：先一句话说结论和它意味着什么（谁表现好、哪里要留意、下一步可以怎么做），' +
    '再挑最关键的一两个数字佐证就够了；不要逐项念数据、不要列清单，' +
    '不要提英文键名、ID、JSON、「字段」「指标名」这类后台说法，把它们换成人话（例如说「在线人数」而不是 viewer_count）。' +
    '数字要准，可以口语化取整（例如 31,826 说成「三万二左右」），结果里没有的就说没查到，不要编造。' +
    '要提时间就顺口带一句是几点的数据；日期和时刻必须成对照抄（例如「2026-12-04 16:37」不能说成「今天 16:37」），不要把不同来源的日期和时刻拼在一起；' +
    '结果里提醒的口径（例如数据已过期、只是半自动采集）换成白话用半句话带上，别省掉。整段像聊天，两三句话以内，答完就停，不要再追问或问还要不要查别的。' +
    '主人这句话如果是在说别的事（例如让你变身、变回、换语言），先照主人这句做（该写的标记照写），再顺带说结果。'
  );
}

/** 查询还没回来时的「接话 + 追问」指令。 */
function bridgeInstruction(job: LookupJob, round: number, max: number): string {
  const head = `\n\n[查询中·${job.source.name}] 你已经在后台帮主人查「${job.question}」，结果还没回来。`;
  if (round <= max) {
    return (
      head +
      '这一轮不要给任何具体数字或结论。用一句自然的话接住主人、让他知道你在查；' +
      '默认不要追问——只有主人这句话缺少必要信息、不问就没法查准时（比如没说是哪个账号、哪个时间段），才问一个最关键的问题；' +
      '主人这句如果是在回答你上一轮的追问，确认收到就好，不要换个角度再问。整段一两句、简短口语。'
    );
  }
  return head + '已经追问过好几轮了，这一轮不要再追问：简短回应主人这句话，并说结果一到你会主动告诉他。';
}

/**
 * 创建查询桥接（每只宠物最多一个进行中的查询）。
 */
export function createLookupTracker(options: LookupTrackerOptions = {}) {
  const inlineWaitMs = options.inlineWaitMs ?? 800;
  const maxBridgeRounds = options.maxBridgeRounds ?? 2;
  const pushAfterMs = options.pushAfterMs ?? 6000;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const jobs = new Map<string, LookupJob>();
  /** 结果缓存：源 id → 最近一次成功结果。 */
  const cache = new Map<string, { result: string; image?: string; finishedAt: number }>();
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 进行中查询的完成信号（prepare 据此短暂等待）。 */
  const pending = new WeakMap<LookupJob, Promise<void>>();

  const clearPush = (petId: string): void => {
    const t = pushTimers.get(petId);
    if (t) clearTimeout(t);
    pushTimers.delete(petId);
  };

  /** 结果到了：用户已经被告知「会主动说」就立刻冒泡；否则等用户一段时间没说话再冒泡。 */
  const schedulePush = (petId: string, job: LookupJob): void => {
    if (!options.onReady || jobs.get(petId) !== job) return;
    clearPush(petId);
    const promised = job.bridged > maxBridgeRounds;
    const wait = promised ? 0 : Math.max(0, job.lastTurnAt + pushAfterMs - now());
    pushTimers.set(
      petId,
      setTimeout(() => {
        pushTimers.delete(petId);
        // 期间用户又说话了（lastTurnAt 推后）且还没到点：重新排一次
        if (!promised && now() < job.lastTurnAt + pushAfterMs) return schedulePush(petId, job);
        if (jobs.get(petId) !== job) return; // 已在对话里交付
        jobs.delete(petId);
        options.onReady?.(petId, job).catch((e: unknown) => {
          log('warn', `[dsh-pet] 查询结果主动播报失败 pet=${petId}：${e instanceof Error ? e.message : String(e)}`);
        });
      }, wait),
    );
  };

  const start = (petId: string, source: LookupSource, question: string): LookupJob => {
    const at = now();
    const hit = cache.get(source.id);
    const job: LookupJob = { source, question, startedAt: at, status: 'pending', bridged: 0, lastTurnAt: at };
    if (hit && at - hit.finishedAt <= source.ttlMs) {
      job.status = 'done';
      job.result = hit.result;
      if (hit.image !== undefined) job.image = hit.image;
      job.finishedAt = hit.finishedAt;
      return job;
    }
    const controller = new AbortController();
    const settled = source
      .fetch(question, controller.signal)
      .then((outcome) => {
        const result = typeof outcome === 'string' ? outcome : outcome.text;
        const image = typeof outcome === 'string' ? undefined : outcome.image;
        job.status = 'done';
        job.result = result;
        if (image !== undefined) job.image = image;
        job.finishedAt = now();
        cache.set(source.id, { result, ...(image !== undefined ? { image } : {}), finishedAt: job.finishedAt });
        log('info', `[dsh-pet] 查询完成 pet=${petId} source=${source.id} ${job.finishedAt - job.startedAt}ms`);
      })
      .catch((e: unknown) => {
        job.status = 'failed';
        job.error = e instanceof Error ? e.message : String(e);
        job.finishedAt = now();
        log('warn', `[dsh-pet] 查询失败 pet=${petId} source=${source.id}：${job.error}`);
      })
      .finally(() => schedulePush(petId, job));
    pending.set(job, settled);
    return job;
  };

  /**
   * 这一轮对话开始前调用：必要时发起查询、短暂等待，并给出要附给模型的指令。
   *
   * @param petId - 宠物 id。
   * @param userText - 用户这句话。
   * @param sources - 当前生效的查询源（每轮现读配置）。
   */
  const prepare = async (petId: string, userText: string, sources: readonly LookupSource[]): Promise<LookupPlan> => {
    const matched = sources.find((s) => s.match(userText));
    let job = jobs.get(petId);
    // 命中了一个新的源（换了话题问另一个源，或上次失败了）：开新查询，旧的作废；
    // 同一个源还在查或已查到未交付，就沿用它
    if (matched && (!job || job.source.id !== matched.id || job.status === 'failed')) {
      clearPush(petId);
      job = start(petId, matched, userText);
      jobs.set(petId, job);
    }
    if (!job) return { instruction: '', state: 'none' };
    job.lastTurnAt = now();
    clearPush(petId);
    if (job.status === 'pending') {
      const p = pending.get(job);
      if (p) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, inlineWaitMs)))]);
        if (timer) clearTimeout(timer);
      }
    }
    if (job.status !== 'pending') {
      jobs.delete(petId);
      clearPush(petId);
      return {
        instruction: resultInstruction(job),
        state: job.status === 'failed' ? 'failed' : 'answered',
        sourceId: job.source.id,
        ...(job.status === 'done' && job.image !== undefined ? { image: job.image } : {}),
      };
    }
    job.bridged += 1;
    return {
      instruction: bridgeInstruction(job, job.bridged, maxBridgeRounds),
      state: job.bridged > maxBridgeRounds ? 'promised' : 'bridging',
      sourceId: job.source.id,
    };
  };

  /** 停掉所有待发的主动播报（插件卸载时）。 */
  const dispose = (): void => {
    for (const t of pushTimers.values()) clearTimeout(t);
    pushTimers.clear();
    jobs.clear();
  };

  return { prepare, dispose, peek: (petId: string) => jobs.get(petId) };
}

/** 查询桥接实例类型。 */
export type LookupTracker = ReturnType<typeof createLookupTracker>;
