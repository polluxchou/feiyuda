/**
 * 独立模式的模型传输层：封装 OpenAI 兼容与 Anthropic 两种协议的流式调用。
 *
 * 不负责设置校验与限流（见 ai-provider），也不负责选择模型。
 * 必须始终成立：请求只能发往配置推导出的那个端点；鉴权头由本层重建，
 * 绝不沿用 SDK 从环境或配置目录推断出的凭据。
 * @module dsh-pet/src/standalone/ai-transport
 */
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import type { StandaloneAiSettings } from './ai-config.ts';
import { BUILTIN_SERVICES, sameEndpoint } from './services.ts';

/** fetch 的形状，便于测试替换。 */
export type AiFetch = typeof globalThis.fetch;
/** 一条纯文本消息。 */
export interface AiTextMessage {
  role: 'user' | 'assistant';
  content: string;
}
/** 一次请求的系统提示与消息序列。 */
export interface AiRequest {
  system: string;
  messages: AiTextMessage[];
}
/** 传输事件：只有文本增量与拒绝标记。 */
export type AiTransportEvent = { text?: string; refusal?: boolean };
/** SDK 的静默 logger，避免把请求细节写进日志。 */
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** 会话 ID：进程内只生成一次，保证同一家服务商的每个请求都带同一个值。 */
let sessionId: string | undefined;

/**
 * 目标地址要求的额外请求头。
 *
 * 只有名录里声明了 `sessionHeader` 的服务商才会带；opencode Go 缺这个头会 400（无法路由）。
 * @param baseUrl - 本次请求的地址。
 * @returns 需要附加的头；不需要时为空对象。
 */
export function serviceHeaders(baseUrl: string): Record<string, string> {
  // 先按整条地址匹配；用户手改过路径（比如换成 zen 地址）时，同源也算命中——
  // 这个头是 opencode 侧的入口要求，跟具体路径无关。
  const def = BUILTIN_SERVICES.find((entry) => {
    if (!entry.sessionHeader) return false;
    if (sameEndpoint(baseUrl, entry.baseUrl)) return true;
    try {
      return new URL(baseUrl).origin === new URL(entry.baseUrl).origin;
    } catch {
      return false;
    }
  });
  if (!def?.sessionHeader) return {};
  sessionId ??= randomUUID();
  return { [def.sessionHeader]: sessionId };
}

/**
 * 重建请求目标与鉴权头的 fetch 包装。
 * @param settings - 成品配置。
 * @param fetcher - 底层 fetch。
 * @returns 只允许配置端点通过的 fetch。
 */
export function isolatedFetch(settings: Readonly<StandaloneAiSettings>, fetcher: AiFetch): AiFetch {
  // 端点由配置推导，SDK 拼出的地址必须逐一命中，否则拒绝发出。
  const base = settings.baseUrl.replace(/\/+$/, '');
  const expected = base + (settings.protocol === 'anthropic' ? '/v1/messages' : '/chat/completions');
  return async (url, init) => {
    const beta =
      settings.protocol === 'anthropic' &&
      new URL(base).origin === 'https://api.anthropic.com' &&
      settings.model === 'claude-opus-5-5';
    const urlStr = String(url);
    const validOpenAi =
      settings.protocol === 'openai-compatible' &&
      (urlStr === expected || urlStr === base + '/chat/completions' || urlStr === base + '/v1/chat/completions');
    const validAnthropic =
      settings.protocol === 'anthropic' &&
      (urlStr === expected + (beta ? '?beta=true' : '') ||
        urlStr === base + '/messages' ||
        urlStr === base + '/v1/messages' + (beta ? '?beta=true' : ''));
    if (!validOpenAi && !validAnthropic) throw new Error('Unexpected standalone AI endpoint.');
    // 所有头都由本层重建：SDK 可能从环境继承自定义鉴权头，即使已经给出显式密钥。
    // 服务商要求的会话头也在这里补上，缺它会被直接判 400。
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'application/json',
      ...serviceHeaders(base),
    });
    if (settings.protocol === 'anthropic') {
      headers.set('x-api-key', settings.apiKey);
      headers.set('anthropic-version', '2023-06-01');
      if (new URL(base).origin === 'https://api.anthropic.com' && settings.model === 'claude-opus-5-5') {
        // 只有第一方 Opus 才启用服务端回退 beta，第三方端点不应收到这个头。
        headers.set('anthropic-beta', 'server-side-fallback-2026-07-01');
      }
    } else headers.set('authorization', `Bearer ${settings.apiKey}`);
    return fetcher(url, { method: 'POST', body: init?.body, headers, signal: init?.signal, redirect: 'error' });
  };
}

/**
 * 按协议调用官方 SDK，产出文本增量与拒绝事件。
 * @param settings - 成品配置。
 * @param request - 规范化后的请求。
 * @param signal - 取消信号。
 * @param fetcher - 底层 fetch。
 * @returns 文本增量的异步序列。
 * @throws 端点不符或 SDK 调用失败时抛出。
 */
export async function* sdkTextStream(
  settings: Readonly<StandaloneAiSettings>,
  request: AiRequest,
  signal: AbortSignal,
  fetcher: AiFetch,
): AsyncIterable<AiTransportEvent> {
  // SDK 自带的重试与日志会绕过本层的边界控制，全部关掉。
  const shared = {
    apiKey: settings.apiKey,
    baseURL: settings.baseUrl.replace(/\/+$/, ''),
    maxRetries: 0,
    timeout: settings.timeoutMs,
    fetch: isolatedFetch(settings, fetcher),
    logger: quiet,
    logLevel: 'off' as const,
  };
  if (settings.protocol === 'openai-compatible') {
    const client = new OpenAI({ ...shared, organization: null, project: null, webhookSecret: null });
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      ...(request.system ? [{ role: 'system' as const, content: request.system }] : []),
      ...request.messages,
    ];
    const stream = await client.chat.completions.create(
      { model: settings.model, messages, stream: true, max_tokens: settings.maxTokens, n: 1 },
      { signal },
    );
    for await (const event of stream) {
      const delta = event.choices.find((choice) => choice.index === 0)?.delta;
      if (delta?.refusal) yield { refusal: true };
      if (delta?.content) yield { text: delta.content };
    }
    return;
  }
  // 显式置空 authToken，阻断 SDK 从环境、OAuth 或配置目录解析凭据。
  const client = new Anthropic({ ...shared, authToken: null, webhookKey: null });
  const opus = settings.model === 'claude-opus-5-5';
  const firstParty = new URL(settings.baseUrl).origin === 'https://api.anthropic.com';
  const parameters = {
    model: settings.model,
    max_tokens: settings.maxTokens,
    system: request.system,
    messages: request.messages,
    stream: true as const,
    ...(opus ? { thinking: { type: 'adaptive' as const }, output_config: { effort: 'low' as const } } : {}),
  };
  const stream =
    opus && firstParty
      ? await client.beta.messages.create(
          { ...parameters, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          { signal },
        )
      : await client.messages.create(parameters, { signal });
  for await (const event of stream) {
    if (event.type === 'message_delta' && event.delta.stop_reason === 'refusal') yield { refusal: true };
    // 只转发增量文本：累计内容与思考块重复转发会让调用方拿到重复文本。
    if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') yield { text: event.delta.text };
  }
}

/** 工具循环最多几轮：模型连续要求调用工具超过这个数就停下，防止来回打转。 */
export const MAX_TOOL_ROUNDS = 3;

/** 工具循环用到的最小工具形状（定义 + 执行器），见 ./guild/tools。 */
/** 挂了工具时追加到 system 的使用规则。 */
const TOOL_USE_RULE =
  '【工具使用规则】需要竞品/直播间数据时，必须在这一轮直接调用工具拿到结果再回答；' +
  '不要回「我去查一下」「稍等」之类再结束回复，也不要凭印象编数据。' +
  '每次被问到都要重新查：后台数据随时在更新，对话历史里之前查过的结果或说过的「查不到」都不能直接沿用。' +
  '主人提到的账号可能带 @ 前缀，原样写进问题即可。' +
  '调用时把对话上下文（时间窗口、指定的直播间、上一轮提到的条件）写进一句完整的问题。' +
  '拿到结果后用自己的口吻简短转述，保留关键数字。';

export interface AiTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  run(args: unknown, signal: AbortSignal): Promise<string>;
  /** 主人这句话是否一定要先调这个工具（第一轮强制调用，不交给模型判断）。 */
  mustCall?(userText: string): boolean;
}

/**
 * 带工具的一次对话（仅 OpenAI 兼容协议）：非流式调用，模型要调工具就执行后把结果回填再问，
 * 直到模型给出正文或到达轮数上限。正文整段作为一个文本事件产出。
 * @param settings - 成品配置。
 * @param request - 规范化后的请求。
 * @param tools - 可用工具；名字不在其中的调用一律回「未知工具」。
 * @param signal - 取消信号（工具执行也受它约束）。
 * @param fetcher - 底层 fetch（只用于模型请求；工具自己发请求）。
 * @param onToolCall - 工具被调用时的通知（只给名字，不给参数，用于日志）。
 * @returns 文本事件序列。
 */
export async function* sdkToolChat(
  settings: Readonly<StandaloneAiSettings>,
  request: AiRequest,
  tools: readonly AiTool[],
  signal: AbortSignal,
  fetcher: AiFetch,
  onToolCall?: (name: string) => void,
): AsyncIterable<AiTransportEvent> {
  if (settings.protocol !== 'openai-compatible') throw new Error('Tool calling needs an OpenAI-compatible endpoint.');
  const client = new OpenAI({
    apiKey: settings.apiKey,
    baseURL: settings.baseUrl.replace(/\/+$/, ''),
    maxRetries: 0,
    timeout: settings.timeoutMs,
    fetch: isolatedFetch(settings, fetcher),
    logger: quiet,
    logLevel: 'off' as const,
    organization: null,
    project: null,
    webhookSecret: null,
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const toolDefs: OpenAI.Chat.Completions.ChatCompletionTool[] = tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
  // 人设提示要求回复短、像聊天，模型容易只说「我去查一下」而不真的调工具：这里补一条硬性规则。
  const system = [request.system, TOOL_USE_RULE].filter(Boolean).join('\n\n');
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
    ...request.messages,
  ];
  // 模型会被对话历史里自己说过的「查不到」带偏而不再调工具：命中关键词时第一轮直接指定工具
  const last = request.messages[request.messages.length - 1];
  const lastText = last?.role === 'user' ? last.content : '';
  const forced = tools.find((tool) => tool.mustCall?.(lastText));
  for (let round = 0; ; round++) {
    // 最后一轮不再给工具：逼模型用已拿到的结果作答，而不是继续要工具
    const offerTools = round < MAX_TOOL_ROUNDS;
    const toolChoice: OpenAI.Chat.Completions.ChatCompletionToolChoiceOption =
      round === 0 && forced ? { type: 'function', function: { name: forced.name } } : 'auto';
    const completion = await client.chat.completions.create(
      {
        model: settings.model,
        messages,
        max_tokens: settings.maxTokens,
        n: 1,
        ...(offerTools ? { tools: toolDefs, tool_choice: toolChoice } : {}),
      },
      { signal },
    );
    const message = completion.choices.find((choice) => choice.index === 0)?.message;
    if (!message) return;
    if (message.refusal) {
      yield { refusal: true };
      return;
    }
    const calls = (message.tool_calls ?? []).filter((call) => call.type === 'function');
    if (!offerTools || calls.length === 0) {
      if (message.content) yield { text: message.content };
      return;
    }
    messages.push({ role: 'assistant', content: message.content ?? '', tool_calls: calls });
    for (const call of calls) {
      const tool = byName.get(call.function.name);
      onToolCall?.(call.function.name);
      let output: string;
      if (!tool) {
        output = `未知工具：${call.function.name}`;
      } else {
        let args: unknown;
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = undefined;
        }
        output = args === undefined ? '工具参数不是合法 JSON' : await tool.run(args, signal);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
}

/** 判断是否为鉴权失败。 */
export function isAuthenticationFailure(error: unknown): boolean {
  return (
    error instanceof OpenAI.AuthenticationError ||
    error instanceof OpenAI.PermissionDeniedError ||
    error instanceof Anthropic.AuthenticationError ||
    error instanceof Anthropic.PermissionDeniedError
  );
}
/** 判断是否为限流失败。 */
export function isRateLimitFailure(error: unknown): boolean {
  return error instanceof OpenAI.RateLimitError || error instanceof Anthropic.RateLimitError;
}
