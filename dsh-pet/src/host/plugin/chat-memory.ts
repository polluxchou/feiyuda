/**
 * 对话与记忆：读写记忆文件、串行化对话队列、维护活跃宠物并生成碎碎念与回复。
 *
 * 不拼人设（人设归配置），不发网络请求（归 ./chat、./whisper）。
 * 依赖由 apply 显式传入（见输入类型），模块内不读全局、不建单例。
 * @module dsh-pet/src/host/plugin/chat-memory
 */
import { dirname, join } from 'node:path';
import {
  CHAT_TIMEOUT_MS,
  generateChat,
  type ChatGenerateInput,
  type ChatGenerateResult,
  type ChatMemoryMessage,
} from '../chat.ts';
import {
  BOY_FORM_HINT,
  REVERT_HINT,
  asksToRevert,
  chatActionNames,
  extractFormSwitch,
  formSwitchInstruction,
  phraseAction,
  transformAnimation,
} from '../chat-action.ts';
import { createPetForms } from '../pet-form.ts';
import { currentEnvironment, type EnvironmentFacts } from '../environment.ts';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { composeSystemPrompt, petPersona } from '../persona.ts';
import { festivalOf } from '../time-context.ts';
import { findPetInstance, readAllConfig, removeRoundsByTs, sliceMemoryRounds } from '../config.ts';
import type { PetImageRef } from '../image-attachment.ts';
import { limitPool, matchMeme, pickMeme, readMemePool, type MemeEntry } from '../memes.ts';
import { generateWhisper } from '../whisper.ts';
import { createMemoryOrphans } from './memory-orphans.ts';
import { configuredModel } from '../model-selection.ts';
import { SLEEP_TALK_INSTRUCTION } from '../whisper.ts';
import { pickVoiceSurface, type VoiceTarget } from '../surface.ts';
import { createLookupTracker, lookupSourcesFromConfig, resultInstruction, type LookupJob } from '../lookup.ts';
import { guildLookupSource } from '../lookup-guild.ts';
import { DEFAULT_LIVE_SHOT_API_BASE } from '../live-shot.ts';
import { asksToRemember, createMemoryNotes, notesSection } from '../memory-notes.ts';
import {
  createPetLanguages,
  extractLanguageSwitch,
  inferLanguageSwitch,
  languageInstruction,
  whisperLanguageLine,
} from '../pet-language.ts';
import type { HostSetup } from './setup.ts';
import type { HostContext } from './context.ts';
import {
  DEFAULT_MEMORY_TIMEOUT_MS,
  resolveChatMemoryProvider,
  type CaptureTurn,
  type ChatMemoryProvider,
  type ChatRequest,
  type ChatTurn,
  type RecallRequest,
} from '../chat-memory-provider.ts';

/** 校验召回补丁里的历史项：形状不对的整段丢弃，避免坏数据把生成打崩。 */
function isChatTurn(value: unknown): value is ChatTurn {
  const turn = value as { role?: unknown; content?: unknown; ts?: unknown } | null;
  return (
    (turn?.role === 'user' || turn?.role === 'assistant') &&
    typeof turn?.content === 'string' &&
    typeof turn?.ts === 'number'
  );
}

/** 校验召回返回的请求体：三个字段都得在，形状不对整份丢弃。 */
function isChatRequest(value: unknown): value is ChatRequest {
  if (!value || typeof value !== 'object') return false;
  const body = value as { system?: unknown; history?: unknown; userText?: unknown };
  return (
    typeof body.system === 'string' &&
    typeof body.userText === 'string' &&
    Array.isArray(body.history) &&
    body.history.every(isChatTurn)
  );
}

/** 校验生成结果：成功要有文本，失败要给核心认得的 reason；形状不对整份丢弃。 */
function isChatGenerateResult(value: unknown): value is ChatGenerateResult {
  const result = value as { ok?: unknown; text?: unknown; reason?: unknown } | null;
  if (!result || typeof result !== 'object') return false;
  if (result.ok === true) return typeof result.text === 'string';
  return result.ok === false && (result.reason === 'provider-missing' || result.reason === 'generate-error');
}

/** 生成成功后的这一轮回复。 */
interface GeneratedTurn {
  readonly text: string;
  readonly image?: string;
  readonly action?: string;
}

/** 一轮对话的只读上下文：读盘与纯计算的结果。 */
interface ChatContext {
  readonly cfg: Record<string, Record<string, unknown>>;
  readonly found: { conf: Record<string, unknown>; pet: Record<string, unknown>; entry: string };
  readonly pool: MemeEntry[];
  readonly actions: string[];
  readonly list: ChatMemoryMessage[];
  readonly system: string;
}

/** 这一句该由哪一端念：取宠物实例的 display 推导（桌面优先）；两端都不显示时为 `undefined`。 */
function voiceTargetFor(pet: Record<string, unknown>): VoiceTarget | undefined {
  return pickVoiceSurface(String(pet.display ?? '')) ?? undefined;
}

/** 对话与记忆的输入：装配期对象与更早的工厂。 */
export type ChatMemoryInput = {
  /** 宿主上下文（apply 收到的那一个）。 */
  ctx: HostContext;
} & Pick<HostSetup, 'configPaths'> &
  Pick<HostSetup, 'log'> &
  Pick<HostSetup, 'memeDirsFor'> &
  Pick<HostSetup, 'playback'> &
  Pick<HostSetup, 'state'> &
  Pick<HostSetup, 'userRoot'> & {
    /**
     * 先把要念的这句合成进语音缓存（字与声同时出）：写气泡前等它，端上再取就命中缓存、立刻开播。
     * 不给则照旧先出字。失败或超时都不挡气泡。
     */
    prewarmVoice?: (text: string) => Promise<void>;
    /** 查询源请求用的 fetch（测试注入）；缺省用全局 fetch。 */
    lookupFetch?: typeof fetch;
  };

/**
 * 写气泡前等语音合成的默认上限（ms）：超过就先出字，声音由端上随后补上。
 * 对话要求约 3 秒内有回应：模型约 0.5–1s，edge 语音单句固定开销实测 2.6–3.5s、DeepSeek 语音约 1s，
 * 所以只等一小会——快的语音实现仍能字声同出，慢的不再把整句话拖住。可用 `chatVoiceWaitMs` 调。
 */
const PREWARM_VOICE_DEFAULT_MS = 1200;

/**
 * 对话回答方式（只进对话与查询播报的 system，碎碎念不带）：答完就停，不要顺口反问。
 * 主人的要求：只有回答本身缺信息、没法答完整时才追问，而且只问最关键的一个。
 */
export const ANSWER_STYLE_LINE =
  '【回答方式】回答完就停，不要在句尾顺口反问、追问或抛出新问题（例如「你想看哪个？」「还要我查别的吗？」）；' +
  '只有主人的话缺少必要信息、你没办法答完整时，才问一个最关键的问题。';

/** 读 main 里的一个非负数配置项；缺省 / 非法回 `fallback`。 */
function mainNumber(cfg: Record<string, Record<string, unknown>>, key: string, fallback: number): number {
  const v = Number(cfg.main?.[key]);
  return cfg.main?.[key] !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
}

/**
 * 创建对话与记忆。
 */
export function createChatMemory(deps: ChatMemoryInput) {
  const { ctx, configPaths, log, memeDirsFor, playback, state, userRoot, prewarmVoice, lookupFetch } = deps;

  /** 要念的句子先合成进缓存再出气泡；失败 / 超时只是退回「先出字」。 */
  const warmVoice = async (text: string): Promise<void> => {
    if (!prewarmVoice || text === '') return;
    const waitMs = mainNumber(readAllConfig(configPaths), 'chatVoiceWaitMs', PREWARM_VOICE_DEFAULT_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        // 不等完也照样在后台合成完、进缓存：端上取的时候多半已经命中
        prewarmVoice(text),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        }),
      ]);
    } catch {
      /* 合成失败由语音服务记日志；气泡照出 */
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  // 变身形态（口令切换、落盘保持）：启动时读回并写进 S，渲染端首拉就恢复
  const petForms = createPetForms({
    path: join(userRoot, 'pet-form.json'),
    writePet: (petId, leaf, data) => state.writePet(petId, leaf, data),
    warn: (m) => log.warn(m),
  });
  void petForms.restore();
  // 对话语言（中文 / 英文）：模型理解主人意思后用标记切换，落盘保持（见 ../pet-language）
  const petLanguages = createPetLanguages({ path: join(userRoot, 'pet-language.json'), warn: (m) => log.warn(m) });
  void petLanguages.restore();
  /** 剥掉回复里的语言标记；带了标记就切换并留痕。返回去掉标记的正文。
   *  `fromOwner = false`（查询结果主动播报）只剥标记、不切换：那一轮不是主人说的话，
   *  查询指令本身是中文，模型偶尔用中文播报不代表主人想换语言。 */
  const applyLanguageSwitch = async (petId: string, text: string, fromOwner = true): Promise<string> => {
    const switched = extractLanguageSwitch(text);
    if (!fromOwner) return switched.text;
    // 标记优先；漏写标记时按回复语种兜底（见 inferLanguageSwitch）
    const next = switched.language ?? inferLanguageSwitch(switched.text, petLanguages.get(petId));
    if (next !== undefined && (await petLanguages.set(petId, next))) {
      log.info(
        `[dsh-pet] 对话语言切换 pet=${petId} lang=${next}` + (switched.language === undefined ? '（按回复语种判定）' : ''),
      );
    }
    return switched.text;
  };
  // 命令「当前桌宠」（/pet 选择、/chat 使用）：全局单值不分会话；进程内内存，重启回默认第一只
  let activePetId = '';

  // 碎碎念周期调度的「上次生成时刻」（按宠物）：调度拍据此判断到没到点。
  // 生成结果直接写 S，多端共享同一句由 S 天然保证，不需要第二份缓存。
  const lastWhisperAt = new Map<string, number>();

  // 对话记忆文件（唯一读写方 = 本进程；浏览器/桌面两端都只是客户端 → 同一实例天然共享同一份记忆）。
  // 结构双层：{ <种类桶 assetRoot ?? petId>: { <实例 id>: { messages: ChatMemoryMessage[] } } }
  const memoryPath = join(userRoot, 'memory.json');

  // 对话写操作串行队列：read-modify-write 排队执行，防两端同时对话时交错写盘
  let chatQueue: Promise<void> = Promise.resolve();

  /** 长期记忆是否开启：main.longMemoryEnabled，缺省开（写 false 关掉，关掉后不注入也不整理）。 */
  const longMemoryOn = (cfg: Record<string, Record<string, unknown>>): boolean => cfg.main?.longMemoryEnabled !== false;

  /** 长期记忆笔记（见 ../memory-notes）：滑出原文窗口的轮次由后台调用整理成摘要 + 事实表。
   *  整理用当前对话的模型（与回复同一条 ctx.llm 链路）、不带历史与配图，失败只记日志。 */
  const notes = createMemoryNotes({
    path: join(userRoot, 'memory-notes.json'),
    log,
    generate: async (system, userText) => {
      const result = await generateChat({ ctx, system, history: [], userText });
      return result.ok ? result.text : undefined;
    },
  });

  /** 每只宠物的删除代数：对话开始时记下，写回前比对，变了说明生成期间历史被删过。 */
  const deletedEpoch = new Map<string, number>();

  /** 读记忆文件：不存在 → 空；解析失败/根不是对象 → 记日志 + 空记忆（不备份、不改写源文件） */
  const readMemory = async (): Promise<Record<string, Record<string, { messages: ChatMemoryMessage[] }>>> => {
    let raw: string;
    try {
      raw = await readFile(memoryPath, 'utf8');
    } catch {
      return {}; // 文件不存在 = 尚无记忆
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed as Record<string, Record<string, { messages: ChatMemoryMessage[] }>>;
    } catch (e) {
      log.error(
        `dsh-pet: 记忆文件无法解析（对话将从头开始）：${memoryPath}（${e instanceof Error ? e.message : String(e)}）`,
      );
      return {};
    }
  };

  const writeMemory = async (mem: Record<string, Record<string, { messages: ChatMemoryMessage[] }>>): Promise<void> => {
    await mkdir(userRoot, { recursive: true });
    await writeFile(memoryPath, JSON.stringify(mem, null, 2), 'utf8');
  };

  /** 把一次读写封进串行队列（同进程内防交错），返回 fn 的结果 */
  const withMemoryLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chatQueue.then(fn, fn);
    chatQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /** 某宠物的最终人设 system：实例级 `pets[].whisperPrompt` 优先，没写回落到所属条目的那份。
   *  拼装在 ./persona（纯函数）：人设正文 + 名字声明 + 一行时间背景，时间每次现算；
   *  对话路径传 `{ historyTimes: true }` 追加【历史】说明，碎碎念没有历史，不传。
   *  `env` 是城市与天气：对话、碎碎念、梦话都传——它们说的是同一只宠物此刻的处境。
   *  收 `findPetInstance` 的命中结果而不是 (petId, cfg)：调用方都已解析过，再查只会多一处
   *  「查不到就兜底 main」的不可达分支。 */
  const petSystemPrompt = (
    found: { conf: Record<string, unknown>; pet: Record<string, unknown> },
    options: { historyTimes?: boolean; env?: EnvironmentFacts } = {},
  ): string =>
    composeSystemPrompt({
      prompt: petPersona(found.conf, found.pet),
      name: String(found.pet.name ?? ''),
      id: String(found.pet.id ?? ''),
      now: new Date(),
      ...(options.historyTimes === true ? { historyTimes: true } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });

  /** 对话记忆轮数（1 轮 = 1 问 1 答）：该宠物所属条目的 chatMemoryRounds（合并器已填默认）。
   *  收已解析的条目配置：调用方都已拿到 `findPetInstance` 的结果。 */
  const memoryRounds = (conf: Record<string, unknown>): number => {
    const v = Number(conf.chatMemoryRounds);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
  };

  /**
   * 第三方召回：按 provider 声明的超时 abort，拿到整个请求体。
   *
   * 超时、抛错、返回形状非法一律按「本轮不介入」处理：只记日志，调用方用 `prepared` 继续。
   *
   * @param provider - 本轮生效的实现。
   * @param req - 本轮输入与原始事实。
   * @returns 可用的请求体；没有可用结果时 `undefined`。
   */
  const recallChat = async (provider: ChatMemoryProvider, req: RecallRequest): Promise<ChatRequest | undefined> => {
    const recall = provider.recall;
    if (!recall) return undefined;
    // 竞速而不是只传 signal：provider 可以忽略 signal，核心不能因此挂住。
    const signal = AbortSignal.timeout(provider.timeoutMs ?? DEFAULT_MEMORY_TIMEOUT_MS);
    const deadline = new Promise<undefined>((resolve) => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve(recall.call(provider, req, signal)), deadline]);
      if (result === undefined) return undefined;
      if (!isChatRequest(result)) {
        log.warn('[dsh-pet] 记忆召回返回非法请求体 id=' + provider.id);
        return undefined;
      }
      return result;
    } catch (error) {
      log.warn(
        '[dsh-pet] 记忆召回失败 id=' + provider.id + '：' + (error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    }
  };

  /**
   * 落盘后接收这一轮问答：核心不等待，失败只记实现 id 与原因。
   *
   * @param provider - 本轮生效的实现；与召回同一个，避免写到别处。
   * @param turn - 本轮问答与元信息；action/image 只是名字，不含素材本体。
   */
  const captureTurn = (provider: ChatMemoryProvider, turn: CaptureTurn): void => {
    const capture = provider.capture;
    if (!capture) return;
    void Promise.resolve()
      .then(() => capture.call(provider, turn))
      .catch((error) => {
        log.warn(
          '[dsh-pet] 记忆接收失败 id=' + provider.id + '：' + (error instanceof Error ? error.message : String(error)),
        );
      });
  };

  /** 生成并返回某宠物的一句碎碎念（周期调度、菜单手动触发与命令行共用）：人设取它自己的 whisperPrompt，
   *  没写回落到所属条目；成功写进 S 的 pets.<id>.say——碎碎念 / 命令气泡 / 对话回复在前端是同一条
   *  展示链路，所以共用一个叶子。配图开关开启时从表情包池随机抽 1 张。
   *  失败带回真实 reason（含 unknown-pet / unknown-image），成功带回生成的文本——调用方不必再拉一拍 /state。
   *
   *  @param petId - 目标宠物实例 id。
   *  @param image - 指定配图的名称：给了就只用这张（不受 whisperImageEnabled 门控，手动点图是显式意图），
   *  不在池内返回 unknown-image；缺省 = 按开关随机抽或纯文本。
   *  @param voiceTo - 这一句该由哪一端念；缺省按它自己的 display 推导（桌面优先，见 {@link pickVoiceSurface}）。
   *  路由层带 `?surface=` 的会显式传请求面，其余调用点留空即可。
   *  @param kind - 这次生成的来源：`whisper` = 周期调度，受 `voiceWhisperEnabled` 管；`manual` = 菜单、
   *  斜杠命令、路由主动触发，不看那个开关（用户主动点的就是这一句）。缺省 `manual`。
   */
  const publishWhisper = async (
    petId: string,
    image?: string,
    voiceTo?: VoiceTarget,
    kind: 'whisper' | 'manual' = 'manual',
  ): Promise<
    | { ok: true; text: string; image?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet' | 'unknown-image'; message?: string }
  > => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    // 宠物可能在「校验那次读」与这里之间被删（配置随时会变，两次读之间就是窗口）：
    // 明确失败、不生成不写 S——写下去就是一只已不存在宠物的幽灵叶子（常驻到进程重启）。
    if (!found) return { ok: false, reason: 'unknown-pet', message: '没有这只桌宠：' + petId };
    // 每一类语音由自己的开关决定：周期调度看 voiceWhisperEnabled，手动触发（右键菜单、
    // 斜杠命令）看 voiceEnabled。叶子不带 voiceTo = 谁都不念，气泡照旧弹。
    const whisperVoiceOn = cfg.main?.voiceWhisperEnabled === true;
    const manualVoiceOn = cfg.main?.voiceEnabled === true;
    const voiceOff = kind === 'whisper' ? !whisperVoiceOn : !manualVoiceOn;
    const target = voiceOff ? undefined : (voiceTo ?? voiceTargetFor(found.pet));
    const whisperBase = petSystemPrompt(found, { env: await currentEnvironment() });
    // 碎碎念只带事实（不带摘要）：让它偶尔能提起主人的事，又不至于每句都在复述对话
    const whisperNotes = longMemoryOn(cfg) ? notesSection(await notes.read(found.entry, petId), 'whisper') : '';
    const system = [whisperBase, whisperNotes, whisperLanguageLine(petLanguages.get(petId))]
      .filter((part) => part !== '')
      .join('\n');
    // 池只算一次：点名的图与随机抽图共用同一份（含文件存在性判定）。
    const pool = readMemePool(found.conf.memes, memeDirsFor(found.entry));
    // 点名了却没命中 = 配置写错或图已被删：明确失败，不静默换成另一张（点了 A 却看到 B 会以为坏了）。
    const forced = image === undefined ? undefined : matchMeme(pool, image);
    if (image !== undefined && forced === undefined) {
      return { ok: false, reason: 'unknown-image', message: '表情包不在池内：' + image };
    }
    const meme = forced ?? (found.conf.whisperImageEnabled === true ? pickMeme(pool) : undefined);
    // 模型：条目配置的 whisperModel 优先（留空 = 不指定）；生成侧失败会回落到当前对话的模型重试一次
    const result = await generateWhisper(ctx, {
      system,
      meme,
      preferred: configuredModel(found.conf, 'whisperModel'),
    });
    if (!result.ok) {
      // 失败不写 S：静默跳过 + warn，不伪造文案、不弹错误气泡
      log.warn(
        '[dsh-pet] 碎碎念生成失败 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      // 真实 reason 原样带回：路由若把失败硬编码成 generate-error，独立模式下已算出的
      // provider-missing 就会在边界被吞掉（API.md 描述的降级 reason 正是它）。
      return result;
    }
    if (target) await warmVoice(result.text);
    state.writePet(petId, 'say', {
      text: result.text,
      ...(result.image ? { image: result.image } : {}),
      ...(target ? { voiceTo: target } : {}),
    });
    // 成功也留一行：否则 logs.txt 里「没触发」与「触发了并且成功」无法区分。
    log.info(
      `[dsh-pet] 碎碎念生成成功 pet=${petId}，${result.text.length} 字` +
        (result.image ? `，配图=${result.image}` : ''),
    );
    // 文本随返回值带出，且与刚写进叶子的是同一个变量：两条出口给同一份文本，不是一个真相两个版本
    return { ok: true, text: result.text, ...(result.image ? { image: result.image } : {}) };
  };

  /** 生成并写一句梦话：system 只用人设，功能指令在 whisper（与碎碎念同属代码常量）；不配图、不念、不换动画。
   *  睡着时「换动画」本身就是打扰，所以写 `say` 显式 `anim: false`，也不写 `voiceTo`。
   *  @returns 是否真的生成并写进了 S；失败只留一行日志，调度下一拍再试。 */
  const publishSleepTalk = async (petId: string): Promise<boolean> => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    if (!found) return false;
    const system = [
      petSystemPrompt(found, { env: await currentEnvironment() }),
      whisperLanguageLine(petLanguages.get(petId)),
    ]
      .filter((part) => part !== '')
      .join('\n');
    const result = await generateWhisper(ctx, {
      system,
      preferred: configuredModel(found.conf, 'whisperModel'),
      instruction: SLEEP_TALK_INSTRUCTION,
    });
    if (!result.ok) {
      log.warn(
        '[dsh-pet] 梦话生成失败 pet=' +
          petId +
          ' reason=' +
          result.reason +
          (result.message ? ' ' + result.message : ''),
      );
      return false;
    }
    state.writePet(petId, 'say', { text: result.text, anim: false });
    log.info(`[dsh-pet] 梦话生成成功 pet=${petId}，${result.text.length} 字`);
    return true;
  };

  /** 读本轮上下文：配置、配图池、动作名、最近历史与人设。宠物不存在时返回 `null`。 */
  const readContext = async (petId: string, env: EnvironmentFacts): Promise<ChatContext | null> => {
    const cfg = readAllConfig(configPaths);
    const found = findPetInstance(cfg, petId);
    if (!found) return null;
    // 配图：开关关闭 → 空池（指令与解析都不介入）；目录链按所属条目取。
    // 张数上限（chatImageLimit，0 = 不限制）：整张清单每条消息都要附，截断后费用上限可控。
    const pool =
      found.conf.chatImageEnabled === true
        ? limitPool(readMemePool(found.conf.memes, memeDirsFor(found.entry)), Number(found.conf.chatImageLimit))
        : [];
    // 动作名单：开关开启才取（关掉 = 不注入也不解析）；名单本身为空（没配 categories）同样等于关闭。
    const actions = found.conf.chatAnimationEnabled === true ? chatActionNames(found.conf.animations) : [];
    const mem = await readMemory();
    const bucket = mem[found.entry];
    const existing = bucket && typeof bucket === 'object' && !Array.isArray(bucket) ? bucket[petId] : undefined;
    if (existing !== undefined && (!existing || !Array.isArray(existing.messages))) {
      log.error(`[dsh-pet] 记忆结构异常（messages 不是数组）pet=${petId}，按新会话处理：${memoryPath}`);
    }
    // rounds = 0（用户关掉历史）→ 空历史；否则截尾部 rounds 轮（1 轮 = 1 问 1 答）。
    // 不能写 slice(-rounds * 2)：-0 在 JS 里 === 0，slice(-0) 返回整个数组而不是空。
    const list =
      existing && Array.isArray(existing.messages)
        ? sliceMemoryRounds(existing.messages, memoryRounds(found.conf))
        : [];
    // 人设：实例级 whisperPrompt 优先，没写回落所属条目（与碎碎念同一拼装）。
    // 有历史才追加【历史】段：没有历史时那段话在描述不存在的前缀，只会误导模型。
    const base = petSystemPrompt(found, { historyTimes: list.length > 0, env });
    // 长期记忆段接在人设之后：更早的对话（已滑出原文窗口）整理成的事实与摘要
    const longTerm = longMemoryOn(cfg) ? notesSection(await notes.read(found.entry, petId), 'chat') : '';
    // 语言段放最后：离对话最近，模型最不容易忽略「现在用哪种语言说」
    // 变身段：配了变身动画才教模型用标记变身 / 变回（口令之外的说法靠它理解）
    const formLine =
      transformAnimation(found.conf.animations) === undefined
        ? ''
        : formSwitchInstruction(petForms.get(petId) !== undefined);
    const system = [base, ANSWER_STYLE_LINE, longTerm, formLine, languageInstruction(petLanguages.get(petId))]
      .filter((part) => part !== '')
      .join('\n');
    return { cfg, found, pool, actions, list, system };
  };

  /**
   * 把这一轮写回 memory.json；生成期间历史被删过就整轮丢弃。
   *
   * @param args - 本轮问答、所属条目与开始时的删除代数。
   * @returns 是否真的写入。
   */
  const writeTurn = (args: {
    petId: string;
    entryKey: string;
    text: string;
    reply: GeneratedTurn;
    image?: PetImageRef;
    ts: number;
    epochAtStart: number;
  }): Promise<boolean> =>
    withMemoryLock(async () => {
      if ((deletedEpoch.get(args.petId) ?? 0) !== args.epochAtStart) return false;
      const mem = await readMemory();
      // 坏结构（数组/标量）按空桶重建；messages 不是数组的条目按新会话处理，避免 push 到坏对象上崩溃
      const bucket =
        mem[args.entryKey] && typeof mem[args.entryKey] === 'object' && !Array.isArray(mem[args.entryKey])
          ? mem[args.entryKey]
          : (mem[args.entryKey] = {});
      const existing = bucket[args.petId];
      if (existing !== undefined && (!existing || !Array.isArray(existing.messages))) {
        log.error(`[dsh-pet] 记忆结构异常（messages 不是数组）pet=${args.petId}，按新会话处理：${memoryPath}`);
      }
      const entry = existing && Array.isArray(existing.messages) ? existing : (bucket[args.petId] = { messages: [] });
      // 用户上传的图只存不送：记忆要能还原「这一轮带过图」（聊天记录存档），但不把图本体重发给模型；
      // AI 配的图只回填名称标记（见 chat.ts 的 historyMarkersOf），同样不带图本体。
      entry.messages.push({
        role: 'user',
        content: args.text,
        ts: args.ts,
        ...(args.image ? { image: args.image } : {}),
      });
      entry.messages.push({
        role: 'assistant',
        content: args.reply.text,
        ts: args.ts,
        ...(args.reply.image ? { meme: args.reply.image } : {}),
        // 动作名与配图名同类：落盘只存名字，回放历史时由 chat.ts 以 [动作:名] 回填——
        // 否则模型记不得自己演过什么，用户说「换一个」它无从判断
        ...(args.reply.action ? { action: args.reply.action } : {}),
      });
      await writeMemory(mem);
      return true;
    });

  /** 落盘后请求整理长期记忆（不等待）：攒够滑出窗口的轮数才真的调模型；主人说「记住」就立刻整理。 */
  const requestNotesUpdate = (
    cfg: Record<string, Record<string, unknown>>,
    found: { conf: Record<string, unknown>; pet: Record<string, unknown>; entry: string },
    petId: string,
    userText: string,
  ): void => {
    if (!longMemoryOn(cfg)) return;
    notes.scheduleUpdate({
      entry: found.entry,
      petId,
      petName: String(found.pet.name ?? '') || petId,
      windowRounds: memoryRounds(found.conf),
      force: asksToRemember(userText),
      readMessages: () =>
        withMemoryLock(async () => {
          const leaf = (await readMemory())[found.entry]?.[petId];
          return leaf && Array.isArray(leaf.messages) ? leaf.messages : [];
        }),
    });
  };

  /**
   * 本轮回复由谁生成：实现声明了 `generate` 就用它，否则用内置。
   *
   * 第三方那一步失败即整轮失败，不回落到内置——选了哪个实现就只用哪个。
   *
   * @param provider - 本轮生效的实现。
   * @param input - 与内置生成同形的输入。
   * @returns 回复文本与可选的配图名 / 动作名；失败时是结构化原因。
   */
  const generateReply = async (provider: ChatMemoryProvider, input: ChatGenerateInput): Promise<ChatGenerateResult> => {
    const generate = provider.generate;
    if (!generate) return generateChat(input);
    const signal = AbortSignal.timeout(CHAT_TIMEOUT_MS);
    // 竞速而不是只传 signal：实现忽略 signal 时，核心不能跟着挂住。
    const expired: ChatGenerateResult = {
      ok: false,
      reason: 'generate-error',
      message: `生成超时（${CHAT_TIMEOUT_MS}ms）`,
    };
    const deadline = new Promise<ChatGenerateResult>((resolve) => {
      signal.addEventListener('abort', () => resolve(expired), { once: true });
    });
    try {
      const result = await Promise.race([Promise.resolve(generate.call(provider, input, signal)), deadline]);
      if (isChatGenerateResult(result)) return result;
      log.warn('[dsh-pet] 生成实现返回非法结果 id=' + provider.id);
      return { ok: false, reason: 'generate-error', message: '生成实现返回了非法结果' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('[dsh-pet] 生成实现失败 id=' + provider.id + '：' + message);
      return { ok: false, reason: 'generate-error', message };
    }
  };

  /** 记忆实现：配置里的 id 决定用谁；未注册的 id 在解析时就回落内置，这里补一条日志说明。 */
  const memoryProviderOf = (conf: Record<string, unknown>): ChatMemoryProvider => {
    const memoryConf = conf.memory;
    const configuredId = String(
      memoryConf && typeof memoryConf === 'object' ? ((memoryConf as Record<string, unknown>).provider ?? '') : '',
    ).trim();
    const provider = resolveChatMemoryProvider(configuredId);
    if (configuredId !== '' && configuredId !== provider.id) {
      log.warn('[dsh-pet] 记忆 provider 未注册：' + configuredId + '，本轮用 ' + provider.id);
    }
    return provider;
  };

  /** 把一句回复演出来：动作、气泡、声音（对话回复与查询结果主动播报共用）。 */
  const publishReply = async (
    cfg: Record<string, Record<string, unknown>>,
    pet: Record<string, unknown>,
    petId: string,
    generated: GeneratedTurn,
    /** 查询带回的图（直播间截图等 http(s) 地址）：给了就替换掉表情包配图。 */
    shotUrl?: string,
  ): Promise<void> => {
    // 回复写进 S（与碎碎念同一个叶子：前端本来就是同一条展示链路）。
    // 该由哪一端念按这只宠物的 display 推：对话请求带的是 surface=any，本来就没有具体的一端可用。
    // 对话回复归「手动播报」：用户发了消息才有的这一句，由 voiceEnabled 决定念不念。
    const replyVoiceTo = cfg.main?.voiceEnabled === true ? voiceTargetFor(pet) : undefined;
    // 动作、气泡、声音一起出：先等这句合成进缓存（失败 / 超时就照旧先出字）
    if (replyVoiceTo && generated.text !== '') await warmVoice(generated.text);
    // 动作先写：与 POST /anim 同一条写回链路（记录 + anim 叶子），渲染端据此播放并回报执。
    if (generated.action !== undefined) {
      const record = playback.create(petId, generated.action);
      state.writePet(petId, 'anim', { name: generated.action, playbackId: record.playbackId });
    }
    // 只有动作没有正文（模型只写了标记）→ 不写 say，避免弹一个空气泡。
    if (generated.text !== '') {
      state.writePet(petId, 'say', {
        text: generated.text,
        ...(shotUrl ? { url: shotUrl } : generated.image ? { image: generated.image } : {}),
        // 带动作时显式关掉碎碎念动画：气泡照弹，但不把刚点播的动作顶掉
        ...(generated.action !== undefined ? { anim: false } : {}),
        ...(replyVoiceTo ? { voiceTo: replyVoiceTo } : {}),
      });
    }
  };

  /** 每轮现读查询源：配置里的（main.lookups，改完不必重启）在前，登录了公会后台再挂竞品问答。 */
  const lookupSourcesOf = (cfg: Record<string, Record<string, unknown>>) => {
    const sources = lookupSourcesFromConfig(cfg.main?.lookups, (m) => log.warn(m), lookupFetch);
    // userRoot = $DSH_HOME/dsh-pet，guild.json 也在那里（见 ../standalone/guild/session）
    const shotBase = typeof cfg.main?.liveShotApiBase === 'string' ? cfg.main.liveShotApiBase.trim() : undefined;
    const guild = guildLookupSource(dirname(userRoot), lookupFetch, {
      // 没配就用正式站；配成空串 = 不找截图
      shotApiBase: shotBase === undefined ? DEFAULT_LIVE_SHOT_API_BASE : shotBase || undefined,
      log: (level, message) => log[level](message),
    });
    return guild ? [...sources, guild] : sources;
  };

  /**
   * 查询结果到了而用户没再开口：主动冒泡告诉他，并把这一轮记进对话记忆（下一轮模型知道自己说过什么）。
   * 记忆里 user 那条是一句标注，不是用户原话。
   */
  const pushLookupResult = async (petId: string, job: LookupJob): Promise<void> => {
    const env = await currentEnvironment();
    const epochAtStart = deletedEpoch.get(petId) ?? 0;
    const context = await withMemoryLock(() => readContext(petId, env));
    if (context === null) return;
    const { cfg, found, pool, actions, list, system } = context;
    const generated = await generateReply(memoryProviderOf(found.conf), {
      ctx,
      system,
      history: list,
      userText:
        `（刚才帮主人查的「${job.source.name}」有结果了，现在主动告诉主人，开头不用寒暄）` + resultInstruction(job),
      pool,
      actions,
      preferred: configuredModel(found.conf, 'chatModel'),
    });
    if (!generated.ok) {
      log.warn(`[dsh-pet] 查询结果播报生成失败 pet=${petId}：${generated.message ?? generated.reason}`);
      return;
    }
    // 播报那一轮不是主人说的话：变身 / 语言标记只剥不执行
    generated.text = await applyLanguageSwitch(petId, extractFormSwitch(generated.text).text, false);
    const pushed = await writeTurn({
      petId,
      entryKey: found.entry,
      text: `（查询「${job.source.name}」的结果到了）`,
      reply: generated,
      ts: Date.now(),
      epochAtStart,
    });
    if (pushed) requestNotesUpdate(cfg, found, petId, '');
    await publishReply(cfg, found.pet, petId, generated, job.status === 'done' ? job.image : undefined);
    log.info(`[dsh-pet] 查询结果已主动播报 pet=${petId} source=${job.source.id}`);
  };

  /** 查询桥接：第一次对话时才建（建对话记忆时不读配置），参数读一次，改了需重启 dsh web。 */
  let lookupInstance: ReturnType<typeof createLookupTracker> | undefined;
  const lookupTracker = (cfg: Record<string, Record<string, unknown>>) =>
    (lookupInstance ??= createLookupTracker({
      inlineWaitMs: mainNumber(cfg, 'lookupInlineWaitMs', 800),
      maxBridgeRounds: mainNumber(cfg, 'lookupBridgeRounds', 2),
      pushAfterMs: mainNumber(cfg, 'lookupPushAfterMs', 6000),
      onReady: pushLookupResult,
      log: (level, message) => log[level](message),
    }));

  /** 与某只宠物对话：读上下文 → 召回 → 生成 → 写回 → 通知；生成期间历史被删则丢弃本轮写回。 */
  const chatWithPet = async (
    petId: string,
    text: string,
    image?: PetImageRef,
  ): Promise<
    | { ok: true; text: string; image?: string }
    | { ok: false; reason: 'provider-missing' | 'generate-error' | 'unknown-pet'; message?: string }
  > => {
    // 环境（城市 + 天气）在锁外查：它是网络往返。
    const env = await currentEnvironment();
    const epochAtStart = deletedEpoch.get(petId) ?? 0;
    // 读上下文只占一次短锁：召回与模型调用都在锁外。
    const context = await withMemoryLock(() => readContext(petId, env));
    if (context === null) return { ok: false, reason: 'unknown-pet', message: '没有这只桌宠：' + petId };
    const { cfg, found, pool, actions, list, system } = context;
    const provider = memoryProviderOf(found.conf);
    // 变身口令（如「变成一个吃螃蟹的男孩子」）：命中就必播对应动画，不交给模型挑
    // 主人的规则：「变」+「女孩子」= 变回大肥鱼；「变」+「男孩子」或提到 Eggy / 蛋仔 = 变男孩子。
    // 已是男孩子时：变回优先（「别当男孩子了，变回女孩子」两个词都有）；只是叫名字（没有「变」）不重播变身动画。
    const transformedNow = petForms.get(petId) !== undefined;
    const reverting = transformedNow && asksToRevert(text);
    const phrase = reverting ? undefined : phraseAction(text, found.conf.animations);
    const forced = phrase && !(transformedNow && !/[变變]/.test(text)) ? phrase : undefined;
    if (forced) log.info(`[dsh-pet] 变身口令命中 pet=${petId} anim=${forced.action}`);
    // 形态先切（不等回复）：回复生成失败也照样变身 / 变回
    if (forced) await petForms.set(petId, forced.action);
    else if (reverting) {
      await petForms.set(petId, null);
      log.info(`[dsh-pet] 变回口令命中 pet=${petId}`);
    }
    const formHint = forced ? forced.hint : reverting ? REVERT_HINT : petForms.get(petId) ? BOY_FORM_HINT : '';
    // 查询桥接：命中查询源就在后台开查、只短暂等一下；还没回来就让模型先接话追问（见 ../lookup）
    const plan = await lookupTracker(cfg).prepare(petId, text, lookupSourcesOf(cfg));
    if (plan.state !== 'none') log.info(`[dsh-pet] 查询桥接 pet=${petId} source=${plan.sourceId} state=${plan.state}`);
    // 图片只记尺寸与字节数（不记 base64）：模型不支持读图时 dsh-llm 会把它投影成占位文本，靠这行日志定位
    if (image !== undefined) {
      log.info(
        `[dsh-pet] 对话附带图片 pet=${petId}，${image.width}x${image.height}，${image.bytes} 字节` +
          '（模型不支持读图时内核会以占位文本代替）',
      );
    }
    // 记忆：核心先拼一份完整请求体，provider 可整份替换，也可原样交回。
    const prepared: ChatRequest = {
      system,
      history: list.map(({ role, content, ts }) => ({ role, content, ts })),
      userText: text,
    };
    const festival = festivalOf(new Date());
    const body =
      (await recallChat(provider, {
        petId,
        userText: text,
        prepared,
        raw: {
          persona: petPersona(found.conf, found.pet),
          now: Date.now(),
          env,
          ...(festival === '' ? {} : { festival }),
          memes: pool,
          actions,
          pet: {
            id: String(found.pet.id ?? petId),
            name: String(found.pet.name ?? ''),
            entry: found.entry,
            display: String(found.pet.display ?? ''),
          },
        },
      })) ?? prepared;
    // 模型：条目配置的 chatModel 优先（留空 = 不指定）；生成侧失败会回落到当前对话的模型重试一次
    const generated = await generateReply(provider, {
      ctx,
      system: body.system,
      history: body.history,
      // 查询指令附在最后（召回实现改写过 userText 也不丢），且只进这一次请求、不落记忆
      userText: body.userText + plan.instruction + formHint,
      pool,
      actions,
      preferred: configuredModel(found.conf, 'chatModel'),
      image,
    });
    if (!generated.ok) {
      // 口令已听到：回复生成失败也照样变身（动画与 /anim 同链路），只是这轮没有气泡
      if (forced) {
        const record = playback.create(petId, forced.action);
        state.writePet(petId, 'anim', { name: forced.action, playbackId: record.playbackId });
      }
      return generated;
    }
    if (forced) generated.action = forced.action;
    // 口令没命中、但模型理解到主人要变身 / 变回（写了 [变身:…] 标记）：这里补上真正的切换与动画
    const formSwitch = extractFormSwitch(generated.text);
    generated.text = formSwitch.text;
    if (!forced && !reverting && formSwitch.form === 'boy' && petForms.get(petId) === undefined) {
      const anim = transformAnimation(found.conf.animations);
      if (anim !== undefined) {
        await petForms.set(petId, anim);
        generated.action = anim;
        log.info(`[dsh-pet] 变身（模型理解）pet=${petId} anim=${anim}`);
      }
    } else if (!forced && !reverting && formSwitch.form === 'girl' && petForms.get(petId) !== undefined) {
      await petForms.set(petId, null);
      log.info(`[dsh-pet] 变回（模型理解）pet=${petId}`);
    }
    // 语言标记在落盘、出气泡之前剥掉：记忆与字幕里都不留 [语言:en]
    generated.text = await applyLanguageSwitch(petId, generated.text);
    const now = Date.now();
    // 写回再读一次拿最新内容，占一次短锁；生成期间历史被删过（代数变了）就整轮丢弃。
    const persisted = await writeTurn({
      petId,
      entryKey: found.entry,
      text,
      reply: {
        text: generated.text,
        ...(generated.image !== undefined ? { image: generated.image } : {}),
        ...(generated.action !== undefined ? { action: generated.action } : {}),
      },
      ...(image === undefined ? {} : { image }),
      ts: now,
      epochAtStart,
    });
    if (persisted) {
      requestNotesUpdate(cfg, found, petId, text);
      // 第三方记忆：落盘后异步接收；不等待、失败只记日志，不能影响这一轮回复。
      captureTurn(provider, {
        petId,
        userText: text,
        replyText: generated.text,
        ts: now,
        ...(generated.action !== undefined ? { action: generated.action } : {}),
        ...(generated.image !== undefined ? { image: generated.image } : {}),
      });
    } else {
      // 用户在生成期间删了历史：本轮不落盘、不通知第三方，回复照常返回。
      log.info('[dsh-pet] 生成期间历史被删除，跳过写回与接收 pet=' + petId);
    }
    await publishReply(cfg, found.pet, petId, generated, plan.image);
    // 同一份文本随返回值带出（叶子照写，不是二选一）
    return { ok: true as const, text: generated.text, ...(generated.image ? { image: generated.image } : {}) };
  };

  /** 删除某只宠物的对话记忆：`ts` 缺省 = 清空全部，给了 ts = 只删命中的轮（一轮两条共享 ts，成对删）。
   *  与对话共用同一条串行队列；删除会推进该宠物的删除代数，正在生成的那一轮因此不再写回。
   *  删空的宠物连叶子与空条目一起摘掉：否则 memory.json 里会永久堆着空对象，看不出这里曾有历史。 */
  const deleteHistory = async (
    petId: string,
    ts?: readonly number[],
  ): Promise<{ ok: true; removed: number } | { ok: false; reason: 'unknown-pet'; message: string }> =>
    withMemoryLock(async () => {
      const cfg = readAllConfig(configPaths);
      const found = findPetInstance(cfg, petId);
      // 与对话同一支：宠物随时可能被删，明确失败，不在文件里留没人消费的分桶
      if (!found) return { ok: false as const, reason: 'unknown-pet' as const, message: '没有这只桌宠：' + petId };
      // 删除代数 +1：正在生成的那一轮据此放弃写回，避免「删完又冒出来」
      deletedEpoch.set(petId, (deletedEpoch.get(petId) ?? 0) + 1);
      const mem = await readMemory();
      const byPet = mem[found.entry];
      const before = byPet?.[petId]?.messages;
      const list = Array.isArray(before) ? before : [];
      const kept = ts === undefined ? [] : removeRoundsByTs(list, ts).messages;
      const removed = list.length - kept.length;
      if (removed > 0) {
        const leaf = byPet?.[petId];
        if (kept.length > 0 && leaf !== undefined) {
          leaf.messages = kept;
        } else if (byPet !== undefined) {
          // 清空（或本来就只剩坏数据）：摘掉宠物叶子；条目空了连条目一起摘
          delete byPet[petId];
          if (Object.keys(byPet).length === 0) delete mem[found.entry];
        }
        await writeMemory(mem);
      }
      // 长期笔记跟着删：清空 → 笔记删掉；删到已整理过的轮次 → 标记重建（不在锁里等它写盘之外的事）
      if (removed > 0 || ts === undefined) {
        await notes.onHistoryDeleted(found.entry, petId, ts === undefined ? undefined : ts);
      }
      // 只记数量与动作，不打正文（记忆内容是用户隐私）
      log.info(`[dsh-pet] 删除对话记忆 pet=${petId}，removed=${removed}` + (ts === undefined ? '（清空）' : ''));
      return { ok: true as const, removed };
    });

  /** 已删宠物残留历史的查询与清理（判定与读写细节见 ./memory-orphans）。 */
  const { orphanHistory, deleteOrphans } = createMemoryOrphans({
    configPaths,
    readMemory,
    writeMemory,
    withLock: withMemoryLock,
    log,
  });

  /** 当前活跃宠物 id（会话事件写入，余额与碎念读取）。 */
  const getActivePetId = (): string => activePetId;

  /** 改写当前活跃宠物 id。 */
  const setActivePetId = (id: string): void => {
    activePetId = id;
  };
  return {
    lastWhisperAt,
    memoryPath,
    readMemory,
    memoryRounds,
    publishWhisper,
    publishSleepTalk,
    chatWithPet,
    deleteHistory,
    orphanHistory,
    deleteOrphans,
    getActivePetId,
    setActivePetId,
    /** 宠物当前变身形态（动画名）；原形 = undefined。语音服务据此换嗓子。 */
    petFormOf: (petId: string): string | undefined => petForms.get(petId),
    /** 对话语言存取（`/language` 路由读写；与模型用标记切换的是同一份状态）。 */
    petLanguages,
    /** 长期记忆笔记（读取与测试等待用）。 */
    notes,
  };
}
/** 对话与记忆的产出（供下游工厂按需 Pick）。 */
export type ChatMemory = ReturnType<typeof createChatMemory>;
