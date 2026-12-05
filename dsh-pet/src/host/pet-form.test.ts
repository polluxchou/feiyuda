/**
 * 变身形态存取（src/host/pet-form.ts）：切换写 S、落盘、重启读回；变回写 { anim: null }。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPetForms } from './pet-form.ts';

const setup = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pet-form-'));
  const writes: Array<[string, unknown]> = [];
  const make = () =>
    createPetForms({
      path: join(dir, 'pet-form.json'),
      writePet: (petId, _leaf, data) => writes.push([petId, data]),
      warn: () => {},
    });
  return { dir, writes, make };
};

describe('createPetForms', () => {
  test('变身：写 S + 落盘；同一形态再设不重复写', async () => {
    const { dir, writes, make } = await setup();
    const forms = make();
    assert.equal(await forms.set('main', '变身啃蟹男孩'), true);
    assert.equal(await forms.set('main', '变身啃蟹男孩'), false);
    assert.equal(forms.get('main'), '变身啃蟹男孩');
    assert.deepEqual(writes, [['main', { anim: '变身啃蟹男孩' }]]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'pet-form.json'), 'utf8')), { main: '变身啃蟹男孩' });
  });

  test('变回：写 { anim: null }，文件里删掉这只', async () => {
    const { dir, writes, make } = await setup();
    const forms = make();
    await forms.set('main', '变身啃蟹男孩');
    assert.equal(await forms.set('main', null), true);
    assert.equal(forms.get('main'), undefined);
    assert.deepEqual(writes[writes.length - 1], ['main', { anim: null }]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'pet-form.json'), 'utf8')), {});
  });

  test('重启读回：形态写进 S；文件缺失或损坏都当原形', async () => {
    const { dir, writes, make } = await setup();
    await make().restore();
    assert.deepEqual(writes, []);
    await writeFile(join(dir, 'pet-form.json'), '{坏掉的', 'utf8');
    await make().restore();
    assert.deepEqual(writes, []);
    await writeFile(join(dir, 'pet-form.json'), JSON.stringify({ main: '变身啃蟹男孩', bad: 1 }), 'utf8');
    const forms = make();
    await forms.restore();
    assert.equal(forms.get('main'), '变身啃蟹男孩');
    assert.deepEqual(writes, [['main', { anim: '变身啃蟹男孩' }]]);
  });
});
