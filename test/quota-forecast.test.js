/**
 * 额度节奏分析的测试：换算价、当前速度、窗口预估与端到端分析。
 *
 * 额度读数与历史写在临时目录里，会话日志用内存桩，时间戳写死保证可重复。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import { formatDuration, formatClock, classifyModels, currentSpeed, forecastWindow, analyzeQuota, ANALYSIS_WINDOWS } from '../quota-forecast.js';
import { resetTokenUsageCache } from '../token-usage.js';

const HOUR = 3_600_000; // 一小时
const NOW = Date.UTC(2026, 11, 10, 6, 0, 0); // 固定时刻
const root = mkdtempSync(join(tmpdir(), 'dsh-pet-quota-')); // 临时根目录
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => resetTokenUsageCache()); // 每个用例前都从干净缓存开始
const freshDir = () => mkdtempSync(join(root, 'case-'));

/** 造一条带用量的助手事件；供应商可覆盖，便于测试线路选择。 */
function message(seq, time, total, model = 'deepseek-v4', provider = 'opencode-go') {
  return { type: 'assistant/message', seq, time, data: { usage: { totalTokens: total }, message: { source: { provider, model } } } };
}

/** 造一个只认内存日志的会话查询桩。 */
function makeQuery(sessions) {
  return {
    listSessions: async () => sessions.map((session) => ({ header: { id: session.id, createdAt: session.events[0]?.time ?? NOW } })),
    readSession: async (id) => ({ events: sessions.find((item) => item.id === id).events, inheritedEventCount: 0 }),
  };
}

test('formatDuration：分钟、小时、天的分档', () => {
  assert.equal(formatDuration(30 * 60_000), '30 分钟');
  assert.equal(formatDuration(90 * 60_000), '1 小时 30 分钟');
  assert.equal(formatDuration(50 * HOUR), '2 天 2 小时');
  assert.equal(formatDuration(-1), '0 分钟'); // 负数按 0 处理
});

test('formatClock：非法时区退回 UTC 文本', () => {
  assert.match(formatClock(NOW, 'Asia/Shanghai'), /^\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(formatClock(NOW, 'Not/AZone'), '2026-12-10 06:00');
});

test('classifyModels：只按供应商识别 opencode 线路，同名模型不冒充', () => {
  const list = [
    { provider: 'opencode-go', model: 'glm' },
    { provider: 'deepseek-account', model: 'deepseek-v4' },
    { provider: 'other', model: 'claude' },
  ];
  const classified = classifyModels(list);
  assert.deepEqual(classified.map((item) => item.opencode), [true, false, false]); // 非 OpenCode 供应商即使模型同名也不算
});

test('analyzeQuota：未指定供应商时优先选择 OpenCode 线路，而不是用量最大的其他线路', async () => {
  const dir = freshDir();
  const sessions = [{ id: 's1', events: [
    message(0, NOW - HOUR, 9000, 'deepseek-v4', 'deepseek-account'), // 其他线路的用量大得多
    message(1, NOW - HOUR, 100, 'glm-5', 'opencode-go'), // OpenCode 线路只占很小一部分
  ] }];
  const result = await analyzeQuota(makeQuery(sessions), { now: NOW, dir, timeZone: 'Asia/Shanghai' });
  assert.equal(result.vendor, 'opencode-go'); // 默认应选 OpenCode 线路
  assert.equal(result.models[0].opencode, true); // 该线路下的模型都按 OpenCode 口径标记
});

test('currentSpeed：读数之后的用量优先，没有时退回最近一次差值', () => {
  const samples = { rolling: [{ at: NOW - HOUR, dp: 2, total: 100, calls: 2, gapMs: HOUR }], weekly: [], monthly: [] };
  const prepared = { samples, sinceLast: 70, sinceCalls: 1, lastAt: NOW - HOUR };
  const speed = currentSpeed(prepared, [], NOW, 1000, 2 * HOUR);
  assert.equal(speed.basis, 'since-last');
  assert.equal(speed.recent, 70); // 一小时 70 个 token
  const fallbackSpeed = currentSpeed({ samples, sinceLast: 0, sinceCalls: 0, lastAt: NOW - HOUR }, [], NOW, 1000, 2 * HOUR);
  assert.equal(fallbackSpeed.basis, 'last-delta');
  assert.equal(fallbackSpeed.fallback, 20); // 2% × 1000 / 1 小时
});

test('forecastWindow：额度完成度对应的状态', () => {
  const resetsAt = new Date(NOW + 4 * HOUR).toISOString();
  const base = { key: 'rolling', now: NOW, resetsAt, tokenPerPoint: 1000 };
  assert.equal(forecastWindow({ ...base, percent: null, ratePerHour: null }).state, 'noQuota');
  assert.equal(forecastWindow({ ...base, percent: 100, ratePerHour: null }).state, 'empty');
  assert.equal(forecastWindow({ ...base, percent: 20, ratePerHour: null }).state, 'idle'); // 没有速度就无法判断
  // 剩余 10%，4 小时后重置：每小时 5% 会在重置前用完
  const over = forecastWindow({ ...base, percent: 90, ratePerHour: 5000 });
  assert.equal(over.state, 'over');
  assert.ok(over.etaMs < 4 * HOUR);
  // 每小时 1% 则到重置都用不完
  assert.equal(forecastWindow({ ...base, percent: 90, ratePerHour: 1000 }).state, 'under');
  // 已用 20%、只剩 4 小时：每小时 20% 正好用满
  assert.equal(forecastWindow({ ...base, percent: 20, ratePerHour: 20000 }).state, 'onTrack');
});

test('forecastWindow：窗口刚到重置点时提示刷新', () => {
  const result = forecastWindow({ key: 'weekly', now: NOW, resetsAt: new Date(NOW).toISOString(), percent: 50, tokenPerPoint: 1000, ratePerHour: 1000 });
  assert.match(result.message, /重置/);
});

test('analyzeQuota：换算价、供应商筛选与三窗口预估', async () => {
  const dir = freshDir();
  const resetAt = new Date(NOW + 4 * HOUR).toISOString();
  writeFileSync(join(dir, 'usage.json'), JSON.stringify({
    windows: { rolling: { percent: 40, remaining: 60, limited: false, status: 'ok', resetsAt: resetAt } },
    fetchedAt: new Date(NOW - 2 * HOUR).toISOString(),
    source: 'official',
    history: [
      { at: NOW - 10 * HOUR, windows: { rolling: { percent: 30, resetsAt: resetAt }, weekly: null, monthly: null } },
      { at: NOW - 2 * HOUR, windows: { rolling: { percent: 40, resetsAt: resetAt }, weekly: null, monthly: null } },
    ],
  }));
  const sessions = [{ id: 's1', events: Array.from({ length: 8 }, (_, index) => message(index, NOW - 9 * HOUR + index * HOUR, 5000)) }];
  const result = await analyzeQuota(makeQuery(sessions), { now: NOW, dir, timeZone: 'Asia/Shanghai' });
  assert.equal(result.vendor, 'opencode-go'); // 没有指定时回落到用量最大的供应商
  assert.equal(result.models[0].opencode, true);
  assert.equal(Math.round(result.tokenPerPoint), 3500); // 10% 对应 35000 token
  assert.deepEqual(result.calibration.window, 'rolling'); // 优先用更细的窗口校准
  assert.equal(result.windows.length, ANALYSIS_WINDOWS.length);
  assert.equal(result.windows.filter((item) => item.state !== 'noQuota').length, 1); // 只有 rolling 有读数
  assert.equal(result.overview.key, 'rolling');
});

test('analyzeQuota：指定的供应商/模型不存在时退回全局口径', async () => {
  const dir = freshDir();
  const sessions = [{ id: 's1', events: [message(0, NOW - HOUR, 100)] }];
  const result = await analyzeQuota(makeQuery(sessions), { now: NOW, dir, timeZone: 'Asia/Shanghai', vendor: 'not-there', model: 'not-there' });
  assert.equal(result.vendor, 'opencode-go');
  assert.equal(result.model, ''); // 模型不在当前列表里就当作没筛选
  assert.equal(result.models.length, 1);
});
