/**
 * 对话动作联动的纯逻辑：可表演的动作名单、注入提示词的指令、回复里动作标记的解析。
 *
 * 不做生成与落盘（归 ./chat 与 ./plugin/chat-memory），也不写 S；名单与 animations.categories 同源。
 * 与 ./anim 分开：那边回答「/anim 该不该播、播哪个」，这边只服务对话这一条触发路径。
 * @module dsh-pet/src/host/chat-action
 */

/**
 * 对话联动可用的动作：`animations.categories` 下全部动作（去重，保持配置顺序）。
 *
 * 与 animationNames 分开：待机 / 转向 / 拖拽 / 点击 / 移动 / 事件动画不参与对话联动。
 *
 * @param animations - 成品配置的 animations 段（形状非法 → 空名单）。
 * @returns 按配置顺序排列的动作名；没配 categories 时是空数组。
 */
export function chatActionNames(animations: unknown): string[] {
  const a = (animations && typeof animations === 'object' ? animations : {}) as Record<string, unknown>;
  if (!Array.isArray(a.categories)) return [];
  const out: string[] = [];
  for (const category of a.categories) {
    if (!category || typeof category !== 'object') continue;
    const actions = (category as { actions?: unknown }).actions;
    if (!Array.isArray(actions)) continue;
    for (const name of actions) {
      // 与 animationNames 同一口径：非字符串与空串一律丢弃
      if (typeof name !== 'string' || name === '') continue;
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * 动作指令：与配图指令并列附在 user 正文之后。
 *
 * 句式照配图那句写（省略主语、说「做」而不是「让宠物表演」）：模型自己就是宠物，旁白口吻它不会照做。
 *
 * @param names - 可表演的动作名（{@link chatActionNames} 的结果）；空名单由调用方直接跳过。
 */
export function actionInstruction(names: readonly string[]): string {
  return (
    '\n\n[动作] 回复结尾可选做一个动作给用户看，从下列清单里挑最贴合当前语境的：\n' +
    names.map((name) => '- ' + name).join('\n') +
    '\n挑中就在回复最后另起一行写 [动作:名称]（名称原样照抄）；没有合适的就完全不要写这个标记。'
  );
}

/**
 * 从模型回复里取动作（对话联动的解析半侧）。
 *
 * 所有动作标记都会被剥掉（无效名称也剥——标记不属于用户可见文本），只在命中白名单时采纳第一个。
 * 剥完没有正文时返回空串，由调用方决定不弹气泡。
 *
 * @param text - 模型回复原文。
 * @param names - 白名单（{@link chatActionNames}）；空名单 = 开关关闭，标记照剥但不采纳。
 * @returns 剥掉标记后的正文，以及命中白名单的第一个动作名。
 */
export function extractChatAction(text: string, names: readonly string[]): { text: string; action?: string } {
  // 全局正则带 lastIndex，复用会漏匹配：每次新建一个。
  const tag = /\[动作[:：]\s*([^\]\n]+?)\s*\]/g;
  let action: string | undefined;
  let tagged = false;
  const cleaned = text.replace(tag, (_tag, raw: string) => {
    tagged = true;
    const name = raw.trim();
    if (action === undefined && names.includes(name)) action = name;
    return '';
  });
  if (!tagged) return { text };
  // 标记通常独占一行：剥完会留下空行，压掉它，否则气泡顶部多一截空白。
  const body = cleaned
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return action === undefined ? { text: body } : { text: body, action };
}

/** 变身事件在 `animations.events` 下的键名：口令命中时播这一档的动画。 */
export const TRANSFORM_EVENT = 'transform';

/**
 * 变身口令，两种语序都认（简繁都认，语音识别常见的「变成 / 变身 / 小男孩 / 男生 / 啃螃蟹」也算）：
 *   - 先吃后变：「你吃个螃蟹变身男孩子吧」（主口令）
 *   - 先变后吃：「变为一个吃螃蟹的男孩子」「变成一个吃螃蟹的男孩子」
 * 中间每段限长，避免一大段话里零散出现几个字就误触发。
 */
const CRAB_BOY_PHRASES = [
  /[吃啃][^。！？!?\n]{0,4}蟹[^。！？!?\n]{0,6}[变變][成身为為][^。！？!?\n]{0,6}男(?:孩|生)/,
  /[变變][成身为為][^。！？!?\n]{0,12}[吃啃][^。！？!?\n]{0,4}蟹[^。！？!?\n]{0,8}男(?:孩|生)/,
  // 不提螃蟹的直说：「变身男孩子」「变身成男孩子」「变成男生吧」（实测这两句以前不触发，模型却口头说变了）
  /[变變](?:身|成|为|為)[^。！？!?\n女]{0,6}男(?:孩|生)/,
];

/** 成品配置里变身要播的动画名（`animations.events.transform` 的第一个）；没配为 undefined。 */
export function transformAnimation(animations: unknown): string | undefined {
  const a = (animations && typeof animations === 'object' ? animations : {}) as Record<string, unknown>;
  const events = (a.events && typeof a.events === 'object' ? a.events : {}) as Record<string, unknown>;
  const pool = events[TRANSFORM_EVENT];
  const first: unknown = Array.isArray(pool) ? (Array.isArray(pool[0]) ? pool[0][0] : pool[0]) : undefined;
  return typeof first === 'string' && first !== '' ? first : undefined;
}

/** 变身标记：口令没命中、但模型理解到主人想变身 / 变回时写在回复最后一行。 */
const FORM_MARKER =
  /\[\s*(?:变身|變身|form)\s*[:：]\s*(男孩|男生|boy|蛋仔|eggy|女孩|女生|girl|原形|大肥鱼|大肥魚)\s*\]/gi;

/**
 * 剥掉回复里的变身标记。
 *
 * @param text - 模型回复原文。
 * @returns 去掉标记后的正文；有标记时带上最后一个标记要的形态（`boy` 变身 / `girl` 变回）。
 */
export function extractFormSwitch(text: string): { text: string; form?: 'boy' | 'girl' } {
  let form: 'boy' | 'girl' | undefined;
  const stripped = text.replace(FORM_MARKER, (_m, value: string) => {
    form = /^(男孩|男生|boy|蛋仔|eggy)$/i.test(value) ? 'boy' : 'girl';
    return '';
  });
  return form === undefined ? { text } : { text: stripped.replace(/\n{2,}/g, '\n').trim(), form };
}

/**
 * 对话 system 里的变身段：让模型自己理解「想变身 / 想变回」的各种说法，并用标记告诉程序。
 * 程序只认标记与口令，不认嘴上说的——所以没写标记就不许说自己变了。
 *
 * @param transformed - 当前是否已是男孩子形态。
 */
export function formSwitchInstruction(transformed: boolean): string {
  return transformed
    ? `【变身】你现在是男孩子${BOY_NAME_ZH}（${BOY_NAME_EN}）。主人如果想让你变回女孩子 / 变回大肥鱼（不论怎么说，中英文都算），` +
        '就配合说变回来了，并在回复最后另起一行写 [变身:女孩]；没写这个标记就不会真的变，所以不要只在嘴上说变了。'
    : `【变身】你现在是原本的女孩子模样。主人如果想让你变成男孩子（${BOY_NAME_ZH} / ${BOY_NAME_EN}，不论怎么说，中英文都算），` +
        '就配合说变身了，并在回复最后另起一行写 [变身:男孩]；没写这个标记就不会真的变，所以不要只在嘴上说变了。';
}

/**
 * 用户原话里的变身口令 → 必播动作（不经模型挑选，口令命中就一定播）。
 *
 * @param text - 用户本轮原话（打字或语音识别结果）。
 * @param animations - 成品配置的 animations 段；没配 `events.transform` 时口令不生效。
 * @returns 命中时给出动画名与附在 user 正文后的提示（让回复配合变身）；没命中为 undefined。
 */
export function phraseAction(text: string, animations: unknown): { action: string; hint: string } | undefined {
  if (!asksToTransform(text)) return undefined;
  const first = transformAnimation(animations);
  if (first === undefined) return undefined;
  return {
    action: first,
    hint:
      '\n\n[变身] 主人让你吃个螃蟹变身男孩子，你已经当场变成抱着螃蟹啃的男孩子了，' +
      `这个男孩子叫「${BOY_NAME_ZH}」（英文名 ${BOY_NAME_EN}）：` +
      '用一两句俏皮话配合这次变身、报上新名字，不要写 [动作:…] 标记。',
  };
}

/**
 * 主人定的变身规则（2026-12-05）：一句话里同时有「变」和「男孩子」，或者提到 Eggy / 蛋仔，就是要变男孩子。
 * 不要求两个词挨着（「变……男孩子」中间隔多远都算），简繁都认；旧的螃蟹口令自然也包含在内。
 */
export function asksToTransform(text: string): boolean {
  return (
    (/[变變]/.test(text) && /男(?:孩|生)/.test(text)) ||
    /eggy|蛋仔/i.test(text) ||
    CRAB_BOY_PHRASES.some((re) => re.test(text))
  );
}

/** 变回原形的口令（主人定的规则）：一句话里同时有「变」和「女孩子」（也认「女生」），就是变回大肥鱼。 */
const GIRL_PHRASE = /[变變][为為成回][^。！？!?\n]{0,6}女(?:孩|生)/;

/** 用户原话是不是变回原形的口令。 */
export function asksToRevert(text: string): boolean {
  return (/[变變]/.test(text) && /女(?:孩|生)/.test(text)) || GIRL_PHRASE.test(text);
}

/** 变身后男孩子的名字（主人取的）：中文「蛋仔」，英文 Eggy。 */
export const BOY_NAME_ZH = '蛋仔';
export const BOY_NAME_EN = 'Eggy';

/** 变回原形那一轮附在 user 正文后的提示。 */
export const REVERT_HINT =
  '\n\n[变身] 主人让你变回女孩子，你已经当场变回原来的样子了：用一两句俏皮话配合，不要写 [动作:…] 标记。';

/** 变身期间每轮附在 user 正文后的提示：回话时记得自己现在是男孩子模样、叫什么名字。 */
export const BOY_FORM_HINT =
  `\n\n[变身] 你现在还是抱着螃蟹啃的男孩子模样，名字叫「${BOY_NAME_ZH}」（英文名 ${BOY_NAME_EN}）：` +
  `以${BOY_NAME_ZH}的身份说话，自称${BOY_NAME_ZH}，说英文时叫自己 ${BOY_NAME_EN}。` +
  '主人这句话如果是想让你变回女孩子 / 变回大肥鱼（不论怎么说、中文英文都算），就配合说变回来了，并在回复最后另起一行写 [变身:女孩]。';
