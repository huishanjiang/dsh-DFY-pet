/**
 * 事件播报器的纯逻辑测试，直接从 client.js 源码里抽取函数运行。
 *
 * 客户端 bundle 只能 require 模块图里登记的 id，没法单独 import 兄弟文件，
 * 所以这里不复制逻辑，而是从源码文本里切出这些纯函数再求值，避免实现与测试漂移。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

// 需要抽取的函数名，以及必须一起带上的常量。
const FUNCTIONS = ['readDshPhase', 'diffDshPhase', 'createEventState', 'planEvent', 'pickEventLine', 'decideEventPhase'];
const CONSTANTS = ['EVENT_SLEEP_AFTER_MS', 'EVENT_MERGE_MS', 'EVENT_COOLDOWN'];

function sliceDeclaration(name) { // 从源码里切出一个顶层 function 声明
  const start = source.indexOf(`    function ${name}(`); // 顶层缩进固定为四个空格
  assert.ok(start >= 0, `找不到函数 ${name}`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start)); // 参数表之后的第一个花括号
  let depth = 0; // 花括号配平计数
  for (let i = bodyStart; i < source.length; i += 1) { // 逐字符寻找配对的右花括号
    if (source[i] === '{') depth += 1; // 进入一层
    else if (source[i] === '}') { // 退出一层
      depth -= 1; // 配平
      if (depth === 0) return source.slice(start, i + 1); // 找到结尾
    }
  }
  throw new Error(`函数 ${name} 没有闭合`);
}

function sliceConstant(name) { // 从源码里切出一个顶层 const
  const start = source.indexOf(`    const ${name} = `); // 顶层缩进固定为四个空格
  assert.ok(start >= 0, `找不到常量 ${name}`);
  const lineEnd = source.indexOf(';', start); // 常量都在一行内以分号结束
  return source.slice(start, lineEnd + 1);
}

const extracted = [...CONSTANTS.map(sliceConstant), ...FUNCTIONS.map(sliceDeclaration)].join('\n');
const api = new Function(`${extracted}; return { ${[...FUNCTIONS, ...CONSTANTS].join(', ')} };`)();
const {
  readDshPhase,
  diffDshPhase,
  createEventState,
  planEvent,
  pickEventLine,
  decideEventPhase,
  EVENT_SLEEP_AFTER_MS,
  EVENT_MERGE_MS,
} = api;

/**
 * 造一个假的 DOM 范围，按 DSH 真实渲染的标记模拟：
 * 有 data-running 表示运行中，有 data-error 表示出过错。
 */
function fakeScope({ running = false, failed = false } = {}) {
  return {
    querySelectorAll: () => [], // 新实现不再遍历全部节点
    querySelector: (selector) => {
      if (selector === '[data-chat-running]') return running ? { attributes: { 'data-chat-running': '' } } : null; // 生成中的全局标记
      if (selector === '[class*="turnErrorMessage"], [class*="turnErrorCode"]') return failed ? { attributes: { class: 'x_turnErrorMessage' } } : null; // 失败回合
      return null;
    },
  };
}

test('readDshPhase：没挂载时报告 offline', () => {
  assert.deepEqual(readDshPhase(null), { online: false, running: false, failed: false });
  assert.deepEqual(readDshPhase({}), { online: false, running: false, failed: false });
});

test('readDshPhase：空闲时也算在线，否则永远判不出「跑完了」', () => {
  assert.deepEqual(readDshPhase(fakeScope()), { online: true, running: false, failed: false });
});

test('readDshPhase：有 data-running 就是正在跑', () => {
  assert.equal(readDshPhase(fakeScope({ running: true })).running, true);
  assert.equal(readDshPhase(fakeScope({ running: false })).running, false);
});

test('readDshPhase：有 data-error 就标记失败', () => {
  assert.equal(readDshPhase(fakeScope({ failed: true })).failed, true);
  assert.equal(readDshPhase(fakeScope({ running: true, failed: true })).failed, true);
});

test('diffDshPhase：只有运行状态发生边沿才算事件', () => {
  const idle = { online: true, running: false, failed: false };
  const running = { online: true, running: true, failed: false };
  const failedRun = { online: true, running: true, failed: true };
  assert.equal(diffDshPhase(idle, running), 'thinking');
  assert.equal(diffDshPhase(running, idle), 'done');
  assert.equal(diffDshPhase(failedRun, idle), 'done'); // 结束时读数已正常，失败与否要看第三个参数
  assert.equal(diffDshPhase(failedRun, idle, true), 'error'); // 本轮出过错才算失败
  assert.equal(diffDshPhase(running, running), null);
  assert.equal(diffDshPhase(idle, idle), null);
});

test('diffDshPhase：结束时标记已消失，靠本轮遗留的失败记录仍然判 error', () => {
  const running = { online: true, running: true, failed: false };
  const idle = { online: true, running: false, failed: false };
  assert.equal(diffDshPhase(running, idle, true), 'error'); // 跑的过程中出过错
  assert.equal(diffDshPhase(running, idle, false), 'done'); // 全程没出错
  assert.equal(diffDshPhase(idle, idle, true), null); // 没在跑就不该翻旧账
});

test('diffDshPhase：读不到数据时一律不播', () => {
  const offline = { online: false, running: false, failed: false };
  assert.equal(diffDshPhase({ online: true, running: true, failed: false }, offline), null);
});

test('planEvent：思考没有冷却，每次都直接播', () => {
  const state = createEventState();
  assert.equal(planEvent(state, 'thinking', 1000).action, 'play');
  assert.equal(planEvent(state, 'thinking', 1100).action, 'play');
});

test('planEvent：完成在冷却期内转成合并并累加计数', () => {
  const state = createEventState();
  assert.equal(planEvent(state, 'done', 100_000).action, 'play');
  const merged = planEvent(state, 'done', 105_000); // 5 秒后又完成一次，仍在 30 秒冷却内
  assert.equal(merged.action, 'merge');
  assert.equal(merged.count, 1);
  const again = planEvent(state, 'done', 106_000);
  assert.equal(again.count, 2);
});

test('planEvent：冷却期结束后重新播出并清空计数', () => {
  const state = createEventState();
  planEvent(state, 'done', 100_000);
  planEvent(state, 'done', 105_000); // 进入合并
  const later = planEvent(state, 'done', 100_000 + 30_001); // 冷却已过
  assert.equal(later.action, 'play');
  assert.equal(state.count.done, 0);
});

test('planEvent：合并窗口内的报错也能累加，不会丢事件', () => {
  const state = createEventState();
  planEvent(state, 'error', 50_000);
  const merged = planEvent(state, 'error', 55_000); // 15 秒冷却内
  assert.equal(merged.action, 'merge');
  const still = planEvent(state, 'error', 55_000 + EVENT_MERGE_MS - 1); // 仍在合并窗口
  assert.equal(still.action, 'merge');
});

test('pickEventLine：只有一句时直接返回，不与上次比较', () => {
  assert.deepEqual(pickEventLine(['only'], 0), { key: 'only', index: 0 });
});

test('pickEventLine：随机到上次那句时顺延一位', () => {
  const lines = ['a', 'b', 'c'];
  assert.deepEqual(pickEventLine(lines, 0, () => 0), { key: 'b', index: 1 });
  assert.deepEqual(pickEventLine(lines, 2, () => 0.9), { key: 'a', index: 0 }); // 2 是最后一位，回绕到 0
});

test('pickEventLine：空候选返回空键', () => {
  assert.deepEqual(pickEventLine([], 0), { key: '', index: -1 });
  assert.deepEqual(pickEventLine(undefined, 0), { key: '', index: -1 });
});

test('decideEventPhase：运行中优先判定为思考', () => {
  const now = 1_000_000;
  assert.equal(decideEventPhase({ running: true, asleep: true, now, idleSince: now }), 'thinking');
});

test('decideEventPhase：闲置满阈值就睡着，未满则醒着', () => {
  const now = 10_000_000;
  assert.equal(decideEventPhase({ running: false, asleep: false, now, idleSince: now - EVENT_SLEEP_AFTER_MS }), 'sleep');
  assert.equal(decideEventPhase({ running: false, asleep: false, now, idleSince: now - EVENT_SLEEP_AFTER_MS + 1 }), 'awake');
});

test('decideEventPhase：已睡着且没有新任务时保持睡眠', () => {
  const now = 10_000_000;
  assert.equal(decideEventPhase({ running: false, asleep: true, now, idleSince: now }), 'sleep');
});
