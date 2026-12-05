/**
 * 变身音色选择的测试（src/host/voice/form-voice.ts）。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_FORM_VOICE, pickFormVoice } from './form-voice.ts';

const base = { requested: 'deepseek/stella', configured: 'deepseek/stella' } as const;

test('原形：照用请求的音色', () => {
  assert.equal(pickFormVoice({ ...base, transformed: false, formVoice: 'deepseek/tide' }), 'deepseek/stella');
});

test('变身中：原音色换成配置的变身音色', () => {
  assert.equal(pickFormVoice({ ...base, transformed: true, formVoice: 'edge/zh-CN-YunxiNeural' }), 'edge/zh-CN-YunxiNeural');
});

test('变身中：变身音色没配置或写坏 → 默认男声 deepseek/tide', () => {
  assert.equal(DEFAULT_FORM_VOICE, 'deepseek/tide');
  for (const formVoice of [undefined, '', 42, null]) {
    assert.equal(pickFormVoice({ ...base, transformed: true, formVoice }), 'deepseek/tide');
  }
});

test('变身中：请求点名的不是原音色（设置页试听）→ 不换', () => {
  assert.equal(
    pickFormVoice({ requested: 'edge/zh-CN-XiaoyiNeural', configured: 'deepseek/stella', transformed: true, formVoice: undefined }),
    'edge/zh-CN-XiaoyiNeural',
  );
});

test('变身中：没配置原音色 → 不换', () => {
  assert.equal(
    pickFormVoice({ requested: 'deepseek/stella', configured: undefined, transformed: true, formVoice: undefined }),
    'deepseek/stella',
  );
});
