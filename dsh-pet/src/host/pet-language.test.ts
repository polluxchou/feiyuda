/**
 * 对话语言（中文版 / 英文版）的单元测试：标记解析、指令内容与落盘保持。
 *
 * 跑法：node --experimental-strip-types --test src/host/pet-language.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  createPetLanguages,
  extractLanguageSwitch,
  inferLanguageSwitch,
  languageInstruction,
  whisperLanguageLine,
} from './pet-language.ts';

describe('extractLanguageSwitch', () => {
  test('剥掉标记并给出语言；简繁、全角冒号、英文写法都认', () => {
    assert.deepEqual(extractLanguageSwitch('Sure, English it is!\n[语言:en]'), {
      text: 'Sure, English it is!',
      language: 'en',
    });
    assert.deepEqual(extractLanguageSwitch('好呀，换回中文～\n[語言：zh]'), { text: '好呀，换回中文～', language: 'zh' });
    assert.equal(extractLanguageSwitch('OK [lang: English]').language, 'en');
    assert.equal(extractLanguageSwitch('好 [语言:中文]').language, 'zh');
  });
  test('没有标记：原样返回，不带语言', () => {
    assert.deepEqual(extractLanguageSwitch('今天多云～'), { text: '今天多云～' });
  });
});

describe('inferLanguageSwitch（标记漏写的兜底）', () => {
  test('英文模式下回了中文 → 切中文；夹个英文名不影响', () => {
    assert.equal(inferLanguageSwitch('好嘞，蛋仔切回中文，说话照样嘎嘣脆。', 'en'), 'zh');
    assert.equal(inferLanguageSwitch("It's Eggy! Still munching crab.", 'en'), undefined);
  });
  test('中文模式：中文里夹英文单词不算；整句英文才算', () => {
    assert.equal(inferLanguageSwitch('苹果的英文是 apple，蛋仔刚把蟹钳放下就能答。', 'zh'), undefined);
    assert.equal(inferLanguageSwitch('Sure thing, let us chat in English.', 'zh'), 'en');
    assert.equal(inferLanguageSwitch('OK～', 'zh'), undefined, '太短不判');
  });
});

describe('languageInstruction', () => {
  test('中文模式教模型何时切到英文、翻译不算切换', () => {
    const zh = languageInstruction('zh');
    assert.match(zh, /\[语言:en\]/);
    assert.match(zh, /翻译/);
  });
  test('英文模式要求只说英文，并教切回中文', () => {
    const en = languageInstruction('en');
    assert.match(en, /ONLY in natural/);
    assert.match(en, /\[语言:zh\]/);
  });
  test('碎碎念：中文不加段，英文要求说英文', () => {
    assert.equal(whisperLanguageLine('zh'), '');
    assert.match(whisperLanguageLine('en'), /English/);
  });
});

describe('createPetLanguages', () => {
  test('缺省中文；切英文落盘，新实例读回；切回中文从文件里删掉', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'dsh-pet-lang-')), 'pet-language.json');
    const store = createPetLanguages({ path, warn: () => {} });
    assert.equal(store.get('main'), 'zh');
    assert.equal(await store.set('main', 'en'), true);
    assert.equal(await store.set('main', 'en'), false, '没变不重复写');
    const again = createPetLanguages({ path, warn: () => {} });
    await again.restore();
    assert.equal(again.get('main'), 'en');
    await again.set('main', 'zh');
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  });
});
