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
const FUNCTIONS = ['readDshPhase', 'diffDshPhase', 'createEventState', 'recordEvent', 'planEvent', 'pickEventLine', 'decideEventPhase'];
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
  recordEvent,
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

test('readDshPhase：会话服务说在跑时，没有 DOM 标记也算运行中', () => {
  assert.equal(readDshPhase(fakeScope({ running: false }), true).running, true); // 后台或其他面板的回合：当前视图里没有 data-chat-running
  assert.equal(readDshPhase(fakeScope({ running: false }), false).running, false); // 两路信号都没有才算空闲
});

test('readDshPhase：有 data-error 就标记失败', () => {
  assert.equal(readDshPhase(fakeScope({ failed: true })).failed, true);
  assert.equal(readDshPhase(fakeScope({ running: true, failed: true })).failed, true);
});

test('readDshPhase：空闲稳定期跳过失败标记查询，服务说在跑时跳过 DOM 运行标记', () => {
  const queried = []; // 记录实际查询过的选择器
  const scope = { querySelector: (selector) => { queried.push(selector); return null; } };
  const idle = readDshPhase(scope, false, false); // 上一次和这一次都不在跑
  assert.equal(idle.failed, false);
  assert.deepEqual(queried, ['[data-chat-running]']); // 只查一次运行标记，不查失败子串选择器
  queried.length = 0; // 清空记录
  const running = readDshPhase(scope, true, false); // 会话服务已说在跑
  assert.equal(running.running, true);
  assert.deepEqual(queried, ['[class*="turnErrorMessage"], [class*="turnErrorCode"]']); // 不再重复查 DOM 运行标记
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
  assert.equal(recordEvent(state, 'thinking', 1000).action, 'play');
  assert.equal(recordEvent(state, 'thinking', 1100).action, 'play');
});

test('planEvent：完成在冷却期内转成合并并累加计数', () => {
  const state = createEventState();
  assert.equal(recordEvent(state, 'done', 100_000).action, 'play');
  const merged = recordEvent(state, 'done', 105_000); // 5 秒后又完成一次，仍在 30 秒冷却内
  assert.equal(merged.action, 'merge');
  assert.equal(merged.count, 1);
  const again = recordEvent(state, 'done', 106_000);
  assert.equal(again.count, 2);
});

test('planEvent：合并窗口到期后把攒下的事件补说成一句，条数含首播那条', () => {
  const state = createEventState();
  recordEvent(state, 'done', 100_000); // 第一条立刻播（单数句）
  recordEvent(state, 'done', 101_000); // 窗口内：攒着
  recordEvent(state, 'done', 102_000); // 窗口内：再攒一条
  recordEvent(state, 'done', 103_000); // 窗口内：再攒一条
  const later = planEvent(state, 'done', 100_000 + EVENT_MERGE_MS + 1); // 纯检查触发补说
  assert.equal(later.action, 'play');
  assert.equal(later.count, 4, '一共发生了 4 轮，合并句必须说 4，不能漏掉首播那条');
  assert.equal(state.count.done - state.spoken.done, 0, '说过之后不该再有积压，否则会重复播');
});

test('planEvent：连续两批积压，第二次补说要在上一次的基础上继续数', () => {
  const state = createEventState();
  recordEvent(state, 'done', 0); // 首播
  recordEvent(state, 'done', 1000); // 攒
  recordEvent(state, 'done', 2000); // 攒
  const first = planEvent(state, 'done', EVENT_MERGE_MS + 1);
  assert.equal(first.count, 3, '第一批应说 3 轮');
  recordEvent(state, 'done', EVENT_MERGE_MS + 1000); // 第二批
  recordEvent(state, 'done', EVENT_MERGE_MS + 2000);
  const second = planEvent(state, 'done', EVENT_MERGE_MS * 2 + 2);
  assert.equal(second.count, 5, '累计 5 轮，不能说成 2 轮或 3 轮');
});

test('planEvent：没有新事件时窗口到期返回 idle，不播空句', () => {
  const state = createEventState();
  recordEvent(state, 'done', 100_000); // 播一次，开窗口
  state.count.done += 1; // 模拟窗口内又来了一条（但不经过 recordEvent，模拟补播路径的纯检查）
  state.spoken.done = state.count.done; // 假设这条已经被说出口
  const later = planEvent(state, 'done', 100_000 + EVENT_MERGE_MS + 1); // 纯检查：不该再说一句
  assert.equal(later.action, 'idle', `没有积压时应返回 idle，实际 ${later.action}`);
});

test('planEvent：合并窗口内的报错也能累加，不会丢事件', () => {
  const state = createEventState();
  recordEvent(state, 'error', 50_000); // 第一条立刻播
  const merged = recordEvent(state, 'error', 50_000 + 1000); // 窗口内
  assert.equal(merged.action, 'merge');
  const later = recordEvent(state, 'error', 50_000 + EVENT_MERGE_MS + 1); // 窗口到期
  assert.equal(later.action, 'play', '窗口到期必须把攒下的报错说出去，不能静默吞掉');
  assert.ok(later.count >= 2, `合并句应带上条数，实际 ${later.count}`);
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
