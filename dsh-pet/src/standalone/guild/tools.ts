/**
 * 桌宠对话可调用的工具：目前只有一个——向公会后台提问竞品直播间数据。
 *
 * 范围刻意收窄：桌宠只能调后台的只读问答接口 `POST /api/competitors/ask`，
 * 不碰任何写接口，也不拿令牌去调别的路由。
 * 必须始终成立：工具失败只回给模型一句可读原因（让它照实告诉主人），不抛到对话层。
 * @module dsh-pet/src/standalone/guild/tools
 */
import { currentGuildSession, readGuildSession, refreshGuildSession, type GuildSessionFile } from './session.ts';

/** OpenAI 兼容的函数工具定义 + 执行器。 */
export interface PetTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  run(args: unknown, signal: AbortSignal): Promise<string>;
  /** 主人这句话是否一定要先调这个工具。 */
  mustCall?(userText: string): boolean;
}

/** 单次后台问答的超时：后台要加载全量看板再调一次模型，比普通请求慢。 */
const ASK_TIMEOUT_MS = 45_000;

/** 问题长度上限，与后台 ask-validate 的 MAX_CONTENT 一致。 */
const MAX_QUESTION_CHARS = 2000;

const ASK_TOOL_NAME = 'ask_guild_competitors';

/** 一定要先查后台的说法：@账号，或竞品 / 直播数据相关的词。 */
const MUST_ASK =
  /(?:^|\s)@[\w.]{2,}|竞品|對手|对手|直播间|直播間|开播|開播|涨粉|漲粉|掉粉|粉丝|粉絲|在线人数|在線人數|同时段|同時段/;

/** 后台失败码 → 给模型看的原因（模型据此用自己的口吻告诉主人）。 */
const REASONS: Record<string, string> = {
  unauthorized: '公会后台登录已失效，请主人在终端重新运行 npm run guild:login',
  forbidden: '当前帐号没有竞品数据的权限',
  auth_unavailable: '公会后台的登录服务暂时不可用，稍后再试',
  bad_request: '问题格式不被后台接受',
  not_configured: '公会后台没有配置问答模型',
  upstream: '公会后台的问答模型暂时出错了',
  board: '公会后台读取竞品数据失败',
};

async function postAsk(
  session: GuildSessionFile,
  question: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  return fetcher(`${session.apiBase.replace(/\/+$/, '')}/api/competitors/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ messages: [{ role: 'user', content: question }], locale: 'zh' }),
    signal,
  });
}

/** 造竞品问答工具。 */
export function createGuildAskTool(home: string, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)): PetTool {
  return {
    name: ASK_TOOL_NAME,
    description:
      '查询公会后台（Creator Network OS）里竞品 TikTok 直播间的监测数据并得到分析回答：' +
      '粉丝增长、开播时间与时段习惯、开播场次、直播间在线人数峰值、同时段对比等。' +
      '主人问到竞品、对手、其他直播间的数据或动向时调用；把主人的问题整理成一句完整、具体的中文问题传入。' +
      '注意：没有礼物与营收数据。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要问后台的完整问题，例如「这周哪个竞品涨粉最快？」' },
      },
      required: ['question'],
      additionalProperties: false,
    },
    mustCall: (userText) => MUST_ASK.test(userText),
    async run(args, outerSignal) {
      const question =
        args && typeof args === 'object' && typeof (args as { question?: unknown }).question === 'string'
          ? (args as { question: string }).question.trim().slice(0, MAX_QUESTION_CHARS)
          : '';
      if (!question) return '工具调用失败：缺少 question 参数';
      const signal = AbortSignal.any([outerSignal, AbortSignal.timeout(ASK_TIMEOUT_MS)]);
      try {
        let session = await currentGuildSession(home, fetcher, signal);
        if (!session)
          return readGuildSession(home)
            ? REASONS.unauthorized
            : '还没有登录公会后台，请主人在终端运行 npm run guild:login';
        let res = await postAsk(session, question, fetcher, signal);
        if (res.status === 401) {
          // 令牌可能被后台提前作废：续期一次再试
          session = await refreshGuildSession(home, session, fetcher, signal);
          if (!session) return REASONS.unauthorized;
          res = await postAsk(session, question, fetcher, signal);
        }
        const body = (await res.json().catch(() => null)) as { data?: { answer?: unknown }; error?: unknown } | null;
        if (res.ok && typeof body?.data?.answer === 'string') return body.data.answer;
        const code = typeof body?.error === 'string' ? body.error : '';
        return REASONS[code] ?? `公会后台返回错误（HTTP ${res.status}）`;
      } catch {
        return signal.aborted ? '公会后台响应超时了' : '连不上公会后台（检查后台服务是否在运行）';
      }
    },
  };
}

/**
 * 当前可用的工具：始终挂上竞品问答。
 * 没登录时也挂——否则模型被问到竞品只能瞎编；挂上后工具会如实回「请先登录」。
 */
export function guildTools(home: string, fetcher?: typeof fetch): PetTool[] {
  return [createGuildAskTool(home, fetcher)];
}
