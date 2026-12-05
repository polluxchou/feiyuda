/**
 * 对话语言：`GET /language?pet=` 读，`POST /language?pet=&lang=zh|en` 写。
 *
 * 与对话里模型用 `[语言:en]` 标记切换的是同一份状态（{@link PetRouteDeps.petLanguages}）：
 * 头顶地球键点一下就走这里，对话回复与碎碎念随即改用新语言；反过来模型切了语言，
 * 渲染端下次读也能同步。语音与字幕不在这里管，由渲染端自己说一句提示。
 * 失败一律 HTTP 200 + 失败实体；方法错由协议构造器给真实状态码。
 * @module dsh-pet/src/host/routes/language
 */
import { readAllConfig } from '../config.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import type { RouteResult } from '../http.ts';
import { failResult, methodNotAllowed, okResult } from './result.ts';

/** 对话语言领域：未命中返回 undefined，命中返回应答。 */
export async function handleLanguageRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { configPaths, petLanguages, requirePet } = deps;
  const { method, rest, url } = input;
  // 写成 `rest === 'language'` 的正向分支：scripts/check-openapi.mjs 按这个字面量收集宿主实现的路由
  if (rest === 'language') {
    if (method !== 'GET' && method !== 'POST') return methodNotAllowed();
    try {
      const who = requirePet(url.searchParams, () => readAllConfig(configPaths));
      if (!who.ok) return who.res;
      if (method === 'GET') return okResult({ ok: true, language: petLanguages.get(who.petId) });

      const lang = (url.searchParams.get('lang') ?? '').trim();
      if (lang !== 'zh' && lang !== 'en') return failResult('bad-request', 'lang 必须是 zh 或 en');
      const changed = await petLanguages.set(who.petId, lang);
      return okResult({ ok: true, language: lang, changed });
    } catch (e) {
      return failResult('generate-error', e instanceof Error ? e.message : String(e));
    }
  }
  return undefined;
}
