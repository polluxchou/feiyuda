/**
 * 对话语言（中文版 / 英文版）：桌宠用哪种语言说话，字幕与语音都跟着它走。
 *
 * 切换靠对话模型自己理解主人的意思（不是关键词表）：system 里告诉它「主人想换语言时，
 * 这一轮就直接用新语言回答，并在最后一行写 `[语言:en]` / `[语言:zh]`」，生成后由
 * {@link extractLanguageSwitch} 剥掉标记、记下新语言。所以「说英文吧」「speak English please」
 * 「换回中文」都能切，而「apple 的中文是什么」这类只是问词、翻译的不会切。
 *
 * 语言落盘在 `$DSH_HOME/dsh-pet/pet-language.json`（`{ <petId>: "en" }`，中文是缺省、不落），
 * 重启后保持。语音不必换音色：DeepSeek 的海星 / 暗潮念英文正文即可。
 * @module dsh-pet/src/host/pet-language
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 支持的语言：`zh` 中文（缺省）、`en` 英文。 */
export type PetLanguage = 'zh' | 'en';

/** 切换标记：模型写在回复最后一行；简繁、全半角冒号、英文写法都认。 */
const MARKER = /\[\s*(?:语言|語言|lang(?:uage)?)\s*[:：]\s*(en|english|英文|英语|英語|zh|chinese|cn|中文)\s*\]/gi;

/** 标记里的取值 → 语言。 */
function languageOf(value: string): PetLanguage {
  return /^(en|english|英文|英语|英語)$/i.test(value) ? 'en' : 'zh';
}

/**
 * 从回复里剥掉语言标记。
 *
 * @param text - 模型回复原文。
 * @returns 去掉标记（及其留下的空行）后的正文；有标记时带上最后一个标记表示的语言。
 */
export function extractLanguageSwitch(text: string): { text: string; language?: PetLanguage } {
  let language: PetLanguage | undefined;
  const stripped = text.replace(MARKER, (_m, value: string) => {
    language = languageOf(value);
    return '';
  });
  if (language === undefined) return { text };
  return { text: stripped.replace(/\n{2,}/g, '\n').trim(), language };
}

/**
 * 标记漏写时的兜底：回复整体明显是另一种语言，就当模型已经理解了主人要换语言。
 *
 * system 里要求「当前语言模式下只用这种语言回答」，所以回复换了语种本身就是切换的信号
 * （实测：主人说「换回中文吧」，模型用中文回答了却没写 [语言:zh]）。判得保守：
 * 英文模式下至少 4 个汉字且汉字多于拉丁字母的三分之一才算中文；中文模式下一个汉字都没有、
 * 且至少 10 个拉丁字母才算英文——中文里夹几个英文单词、账号名不会误判。
 *
 * @param text - 已剥掉标记的回复正文。
 * @param current - 当前语言。
 * @returns 判定为换了语言时给出新语言，否则 undefined。
 */
export function inferLanguageSwitch(text: string, current: PetLanguage): PetLanguage | undefined {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (current === 'en') return cjk >= 4 && cjk * 3 > latin ? 'zh' : undefined;
  return cjk === 0 && latin >= 10 ? 'en' : undefined;
}

/**
 * 对话 system 里的语言段：当前用哪种语言说话 + 怎么切换。
 *
 * @param current - 当前语言。
 */
export function languageInstruction(current: PetLanguage): string {
  if (current === 'en') {
    return (
      '【Language】You are currently in English mode: reply ONLY in natural, casual spoken English — ' +
      'same persona, same short length, no Chinese characters (names and account handles stay as they are). ' +
      'If the owner wants you to switch back to Chinese, however they phrase it (e.g. "speak Chinese", ' +
      '「说中文」「换回中文吧」), reply in Chinese this turn and you MUST end with a final line [语言:zh]. ' +
      'Asking what a word means or asking you to translate something is NOT a request to switch.'
    );
  }
  return (
    '【语言】你现在用中文说话。主人如果想让你改用英文跟他说话（不论怎么表达，例如「说英文」「用英语跟我聊」' +
    '「speak English」「let\'s talk in English」），这一轮就直接用自然口语的英文回答，并在回复最后另起一行写 [语言:en]；' +
    '只是问某个英文词的意思、或请你翻译一句话，不算切换，照常用中文回答、不要写这个标记。'
  );
}

/** 碎碎念 / 梦话的语言段：只管用哪种语言说，不教切换（这两条路径没有主人的话可理解）。 */
export function whisperLanguageLine(current: PetLanguage): string {
  return current === 'en' ? '【Language】Say it in short, natural English (about 12 words at most), no Chinese characters.' : '';
}

/** 语言存取的依赖。 */
export interface PetLanguageDeps {
  readonly path: string;
  readonly warn: (message: string) => void;
}

/** 语言存取：get 同步读内存，set 先改内存再异步落盘；启动时 restore 读回上次的设置。 */
export function createPetLanguages(deps: PetLanguageDeps) {
  const languages = new Map<string, PetLanguage>();

  const save = async (): Promise<void> => {
    try {
      await mkdir(dirname(deps.path), { recursive: true });
      await writeFile(deps.path, JSON.stringify(Object.fromEntries(languages), null, 2) + '\n', 'utf8');
    } catch (error) {
      deps.warn('[dsh-pet] 语言设置落盘失败：' + (error instanceof Error ? error.message : String(error)));
    }
  };

  const restore = async (): Promise<void> => {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(deps.path, 'utf8'));
    } catch {
      return; // 文件不存在 = 全是中文
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    for (const [petId, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === 'en') languages.set(petId, 'en');
    }
  };

  return {
    restore,
    get: (petId: string): PetLanguage => languages.get(petId) ?? 'zh',
    /** 返回值 = 语言是否真的变了。 */
    set: async (petId: string, language: PetLanguage): Promise<boolean> => {
      if ((languages.get(petId) ?? 'zh') === language) return false;
      if (language === 'zh') languages.delete(petId);
      else languages.set(petId, language);
      await save();
      return true;
    },
  };
}

export type PetLanguages = ReturnType<typeof createPetLanguages>;
