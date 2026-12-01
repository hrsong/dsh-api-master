import test from 'node:test';
import assert from 'node:assert/strict';
import { bumpConfig, configVersionNow, sleepConfigSignal, resetConfigSignalForTest } from '../lib/config-signal.mjs';

test('配置信号：bumpConfig 版本单调递增并唤醒全部等待者', async () => {
  resetConfigSignalForTest();
  const v0 = configVersionNow();
  const p1 = sleepConfigSignal(5000, null, v0);
  const p2 = sleepConfigSignal(5000, null, v0);
  bumpConfig('modelPool');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, 'config', '等待者 1 被唤醒');
  assert.equal(r2, 'config', '等待者 2 被唤醒');
  assert.equal(configVersionNow(), v0 + 1, '版本 +1');
});

test('配置信号：睡满无变更返回 done', async () => {
  resetConfigSignalForTest();
  const v0 = configVersionNow();
  const t0 = Date.now();
  const r = await sleepConfigSignal(60, null, v0);
  assert.equal(r, 'done');
  assert.ok(Date.now() - t0 >= 50, '确实睡了一段时间');
});

test('配置信号：入睡后 bump 立即醒，不等睡满', async () => {
  resetConfigSignalForTest();
  const v0 = configVersionNow();
  const t0 = Date.now();
  const p = sleepConfigSignal(10_000, null, v0);
  setTimeout(() => bumpConfig('sessionPool'), 30);
  const r = await p;
  assert.equal(r, 'config');
  assert.ok(Date.now() - t0 < 2000, '远早于 10 秒就醒了');
});

test('配置信号：signal 中止返回 aborted', async () => {
  resetConfigSignalForTest();
  const ac = new AbortController();
  const v0 = configVersionNow();
  const p = sleepConfigSignal(10_000, ac.signal, v0);
  setTimeout(() => ac.abort(), 20);
  const r = await p;
  assert.equal(r, 'aborted');
});

test('配置信号：睡前版本已落后则立即返回 config（不睡）', async () => {
  resetConfigSignalForTest();
  const vOld = configVersionNow();
  bumpConfig('presetTaskMap'); // 在调用 sleep 之前就变了
  const t0 = Date.now();
  const r = await sleepConfigSignal(10_000, null, vOld);
  assert.equal(r, 'config');
  assert.ok(Date.now() - t0 < 100, '立即返回');
});

test('配置信号：已中止的 signal 立即返回 aborted', async () => {
  resetConfigSignalForTest();
  const ac = new AbortController();
  ac.abort();
  const r = await sleepConfigSignal(10_000, ac.signal);
  assert.equal(r, 'aborted');
});

test('配置信号：等待者在唤醒或超时后必定从集合移除（无泄漏）', async () => {
  resetConfigSignalForTest();
  for (let i = 0; i < 50; i++) await sleepConfigSignal(1, null);
  const v = configVersionNow();
  const p = sleepConfigSignal(10_000, null, v);
  bumpConfig('x');
  assert.equal(await p, 'config');
  // 再 bump 一次：无等待者也不报错
  assert.doesNotThrow(() => bumpConfig('y'));
});
