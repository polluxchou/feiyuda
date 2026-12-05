/**
 * `/language` 的契约测试：方法白名单、读写、非法 lang，以及与宠物校验的衔接。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { handleLanguageRoutes } from './language.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';

/** 造一份只满足本分支的依赖：内存语言表 + 恒通过的 requirePet。 */
function harness() {
  const store = new Map<string, 'zh' | 'en'>();
  const deps = {
    configPaths: {},
    requirePet: (params: URLSearchParams) => ({ ok: true, petId: params.get('pet') ?? 'main', conf: {} }),
    petLanguages: {
      get: (id: string) => store.get(id) ?? 'zh',
      set: async (id: string, lang: 'zh' | 'en') => {
        const changed = (store.get(id) ?? 'zh') !== lang;
        store.set(id, lang);
        return changed;
      },
    },
  } as unknown as PetRouteDeps;
  const call = (method: string, query = 'pet=main', rest = 'language') =>
    handleLanguageRoutes(deps, {
      url: new URL('http://127.0.0.1/dsh-pet-7340/' + rest + '?' + query),
      rest,
      method,
    } as RouteInput);
  return { store, call };
}

type Json = { status: number; obj?: { ok?: boolean; language?: string; changed?: boolean; reason?: string } };

describe('handleLanguageRoutes', () => {
  test('不是本端点 → 交给后面的处理器', async () => {
    assert.equal(await harness().call('GET', 'pet=main', 'state'), undefined);
  });

  test('非 GET/POST → 405', async () => {
    const result = (await harness().call('DELETE')) as Json;
    assert.equal(result.status, 405);
  });

  test('GET 缺省中文；POST en 后读到英文且 changed 只在变化时为真', async () => {
    const { call } = harness();
    assert.equal(((await call('GET')) as Json).obj?.language, 'zh');
    const first = (await call('POST', 'pet=main&lang=en')) as Json;
    assert.deepEqual([first.obj?.ok, first.obj?.language, first.obj?.changed], [true, 'en', true]);
    const again = (await call('POST', 'pet=main&lang=en')) as Json;
    assert.equal(again.obj?.changed, false);
    assert.equal(((await call('GET')) as Json).obj?.language, 'en');
  });

  test('lang 非法 → 200 + bad-request，不改状态', async () => {
    const { call, store } = harness();
    const result = (await call('POST', 'pet=main&lang=fr')) as Json;
    assert.equal(result.status, 200);
    assert.equal(result.obj?.ok, false);
    assert.equal(result.obj?.reason, 'bad-request');
    assert.equal(store.size, 0);
  });
});
