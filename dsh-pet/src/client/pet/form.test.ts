/**
 * 网页端变身形态仓库（src/client/pet/form.ts）：叶子解析、变化才通知、变回清空。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { applyFormLeaf, formOf, onFormChange } from './form.ts';

describe('form 仓库', () => {
  test('变身 → 变回；同一形态重复写不通知；坏数据忽略', () => {
    const seen: string[] = [];
    const off = onFormChange((petId) => seen.push(petId + ':' + String(formOf(petId))));
    applyFormLeaf('p1', { anim: '变身啃蟹男孩' });
    applyFormLeaf('p1', { anim: '变身啃蟹男孩' });
    applyFormLeaf('p1', 'oops');
    applyFormLeaf('p1', { anim: 42 });
    applyFormLeaf('p1', { anim: null });
    off();
    applyFormLeaf('p1', { anim: '变身啃蟹男孩' });
    assert.deepEqual(seen, ['p1:变身啃蟹男孩', 'p1:null']);
    assert.equal(formOf('p1'), '变身啃蟹男孩');
    assert.equal(formOf('p2'), null);
  });
});
