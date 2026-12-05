/**
 * 说完判定的契约：学底噪 → 持续够响才算开口 → 开口后静够久才算说完；一直不开口按超时放弃。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEndpointer, rmsOf } from './hear-endpoint.ts';

const BLOCK = 64;

function feed(levels: number[]) {
  const ep = createEndpointer();
  const states = levels.map((l) => ep.push(l, BLOCK));
  return { ep, states };
}

const quiet = (ms: number) => Array<number>(Math.ceil(ms / BLOCK)).fill(0.003);
const loud = (ms: number) => Array<number>(Math.ceil(ms / BLOCK)).fill(0.08);

test('rmsOf：空块为 0，常量块等于其绝对值', () => {
  assert.equal(rmsOf(new Float32Array()), 0);
  assert.ok(Math.abs(rmsOf(new Float32Array([0.5, -0.5])) - 0.5) < 1e-9);
});

test('说一句再静下来：先 speaking，静够 1.2 秒才 ended', () => {
  const { ep, states } = feed([...quiet(300), ...loud(1000), ...quiet(1000)]);
  assert.ok(states.includes('speaking'));
  assert.equal(ep.state(), 'speaking'); // 静了 1 秒还不够
  ep.push(0.003, 300);
  assert.equal(ep.state(), 'ended');
});

test('句中短停顿不会被当成说完', () => {
  const { ep } = feed([...quiet(300), ...loud(600), ...quiet(700), ...loud(600), ...quiet(700)]);
  assert.equal(ep.state(), 'speaking');
});

test('一声短促的噪音（< 160ms）不算开口；一直不开口 8 秒后 no-speech', () => {
  const { ep, states } = feed([...quiet(300), 0.2, ...quiet(2000)]);
  assert.ok(!states.includes('speaking'));
  const { ep: ep2 } = feed(quiet(8100));
  assert.equal(ep.state(), 'listening');
  assert.equal(ep2.state(), 'no-speech');
});

test('底噪大时阈值跟着抬高：嘈杂环境的底噪本身不算开口', () => {
  const noisy = Array<number>(60).fill(0.02);
  const { ep } = feed(noisy);
  assert.equal(ep.state(), 'listening');
});
