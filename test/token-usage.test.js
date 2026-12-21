/**
 * Token 用量聚合的测试：时区换算、周期边界、会话日志去重与缓存复用。
 *
 * 会话数据全部用内存桩提供，不读真实日志；时间戳写死，避免跟随系统时钟漂移。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TOKEN_PERIODS, localDate, localHour, startOfLocalDate, addCalendarDays, periodBounds,
  collectTokenUsage, collectUsageRows, resetTokenUsageCache,
} from '../token-usage.js';

const HOUR = 3_600_000; // 一小时
const DAY = 24 * HOUR; // 一天
const NOW = Date.UTC(2026, 11, 10, 6, 0, 0); // 2026-12-10 14:00 东八区，周四
const ZONE = 'Asia/Shanghai';

/** 造一条带用量的助手事件。 */
function message(seq, time, total, provider = 'deepseek-account', model = 'deepseek-v4') {
  return { type: 'assistant/message', seq, time, data: { usage: { totalTokens: total }, message: { source: { provider, model } } } };
}

/** 造一个只认内存日志的会话查询桩。 */
function makeQuery(sessions) {
  return {
    listSessions: async () => sessions.map((session) => ({ header: { id: session.id, createdAt: session.createdAt ?? session.events[0]?.time ?? NOW, ...(session.parent ? { parentSession: session.parent } : {}) } })), // 允许用例覆盖创建时间
    readSession: async (id) => {
      const session = sessions.find((item) => item.id === id);
      if (session.readError === true) throw new Error('unreadable');
      return { events: session.events, inheritedEventCount: session.inheritedEventCount ?? 0 };
    },
  };
}

test('localDate / localHour 按指定时区换算', () => {
  assert.deepEqual(localDate(NOW, ZONE), { y: 2026, m: 12, d: 10 }); // UTC 06:00 是东八区 14:00
  assert.deepEqual(localDate(Date.UTC(2026, 11, 9, 17, 0, 0), ZONE), { y: 2026, m: 12, d: 10 }); // 跨日边界
  assert.equal(localHour(NOW, ZONE), 14);
  assert.equal(localHour(Date.UTC(2026, 11, 9, 17, 0, 0), ZONE), 1);
});

test('startOfLocalDate / addCalendarDays 不依赖固定 24 小时步长', () => {
  const start = startOfLocalDate({ y: 2026, m: 12, d: 10 }, ZONE);
  assert.equal(start, Date.UTC(2026, 11, 9, 16, 0, 0)); // 东八区零点
  assert.deepEqual(addCalendarDays({ y: 2026, m: 12, d: 31 }, 1), { y: 2027, m: 1, d: 1 });
  assert.deepEqual(addCalendarDays({ y: 2026, m: 3, d: 1 }, -1), { y: 2026, m: 2, d: 28 });
});

test('periodBounds：本日、本周一、本月一号三个起点', () => {
  const bounds = periodBounds(NOW, ZONE);
  assert.equal(bounds.day.start, Date.UTC(2026, 11, 9, 16, 0, 0));
  assert.equal(bounds.month.start, Date.UTC(2026, 10, 30, 16, 0, 0)); // 12 月 1 日零点
  const weekDate = bounds.week.startDate;
  assert.equal(new Date(Date.UTC(weekDate.y, weekDate.m - 1, weekDate.d)).getUTCDay(), 1); // 起点必须是周一
  assert.ok(bounds.week.start <= bounds.day.start);
});

test('collectUsageRows：父会话可读时子会话只认自有事件，不重复计数', async () => {
  resetTokenUsageCache();
  const sessions = [
    { id: 'child', parent: 'parent', inheritedEventCount: 2, events: [message(0, NOW - 2 * HOUR, 10), message(1, NOW - 2 * HOUR, 20), { type: 'session/end-seed', seq: 2 }, message(3, NOW - HOUR, 5)] },
    { id: 'parent', events: [message(0, NOW - 2 * HOUR, 10), message(1, NOW - 2 * HOUR, 20)] },
  ];
  const scan = await collectUsageRows(makeQuery(sessions), { now: NOW, force: true });
  assert.equal(scan.rows.reduce((sum, row) => sum + row.total, 0), 35); // 20 + 10 来自父会话，5 来自子会话自有段
});

test('collectUsageRows：父会话读不动或已被删除时，子会话整段认领', async () => {
  const broken = [
    { id: 'child', parent: 'parent', inheritedEventCount: 2, events: [message(0, NOW - 2 * HOUR, 10), message(1, NOW - 2 * HOUR, 20), { type: 'session/end-seed', seq: 2 }, message(3, NOW - HOUR, 5)] },
    { id: 'parent', readError: true, events: [message(0, NOW - 2 * HOUR, 10), message(1, NOW - 2 * HOUR, 20)] },
  ];
  resetTokenUsageCache();
  const scan = await collectUsageRows(makeQuery(broken), { now: NOW, force: true });
  assert.equal(scan.rows.reduce((sum, row) => sum + row.total, 0), 35); // 父会话没读到，子会话就是唯一副本
  assert.equal(scan.sessions.failed, 1);
  const orphan = [{ id: 'child', parent: 'gone', inheritedEventCount: 2, events: [message(0, NOW - 2 * HOUR, 10), message(1, NOW - 2 * HOUR, 20), { type: 'session/end-seed', seq: 2 }, message(3, NOW - HOUR, 5)] }];
  resetTokenUsageCache();
  const orphanScan = await collectUsageRows(makeQuery(orphan), { now: NOW, force: true });
  assert.equal(orphanScan.rows.reduce((sum, row) => sum + row.total, 0), 35);
});

test('collectUsageRows：活动时间表让冷会话不再重放，结果保持不变', async () => {
  const coldTotal = 1000;
  const sessions = [
    { id: 'cold', events: [message(0, NOW - 40 * DAY, coldTotal)] },
    { id: 'old', events: [message(0, NOW - 10 * DAY, 200)] },
    { id: 'hot', events: [message(0, NOW - HOUR, 50)] },
  ];
  const activity = new Map();
  resetTokenUsageCache();
  const first = await collectUsageRows(makeQuery(sessions), { now: NOW, force: true, lastActivity: activity });
  assert.equal(first.sessions.scanned, 3); // 首次没有活动记录，仍然全读一遍
  assert.equal(first.rows.reduce((sum, row) => sum + row.total, 0), 250); // 40 天前的事件在聚合窗口外，不计入
  resetTokenUsageCache();
  const second = await collectUsageRows(makeQuery(sessions), { now: NOW, force: true, lastActivity: activity });
  assert.equal(second.sessions.scanned, 2);
  assert.equal(second.sessions.skipped, 1); // 冷会话直接跳过
  assert.equal(second.rows.reduce((sum, row) => sum + row.total, 0), 250);
});

test('collectUsageRows：创建很早但最近重新活跃的会话仍会统计', async () => {
  const sessions = [
    { id: 'resumed', createdAt: NOW - 200 * DAY, events: [message(0, NOW - HOUR, 10), message(1, NOW - 3 * DAY, 20)] }, // 旧会话，但窗口内有新用量
  ];
  const activity = new Map([['resumed', NOW - 10 * 60_000]]); // Host 记下的最近事件时间在窗口内
  resetTokenUsageCache(); // 清空模块级缓存，避免串用其他用例的结果
  const scan = await collectUsageRows(makeQuery(sessions), { now: NOW, force: true, lastActivity: activity }); // 按活动时间表筛选
  assert.equal(scan.sessions.scanned, 1); // 不应因为创建时间太早被跳过
  assert.equal(scan.rows.reduce((sum, row) => sum + row.total, 0), 30); // 窗口内两天的用量都要计入
});

test('collectTokenUsage：三个周期的合计与序列长度', async () => {
  const sessions = [
    { id: 's1', events: [message(0, NOW - 2 * HOUR, 20), message(1, NOW - 2 * DAY, 30), message(2, NOW - 10 * DAY, 40)] },
  ];
  resetTokenUsageCache();
  const result = await collectTokenUsage(makeQuery(sessions), { now: NOW, timeZone: ZONE });
  for (const period of TOKEN_PERIODS) assert.ok(result.periods[period] !== undefined);
  assert.equal(result.periods.day.totals.total, 20); // 今天只有两小时前那条
  assert.equal(result.periods.week.totals.total, 50); // 加上两天前
  assert.equal(result.periods.month.totals.total, 50); // 十天前落在 11 月，本月窗口不含
  assert.equal(result.periods.day.series.points.length, 24); // 本日按小时切
  assert.equal(result.periods.month.series.points.length, 10); // 12 月 1 日到今天共 10 个点
  assert.equal(result.periods.day.series.points[12].total, 20); // 东八区 14:00 前两小时是 12 点
});

test('collectTokenUsage：同一天内命中缓存，force 时重算', async () => {
  const sessions = [{ id: 's1', events: [message(0, NOW - HOUR, 5)] }];
  resetTokenUsageCache();
  let reads = 0;
  const query = makeQuery(sessions);
  const counting = { listSessions: query.listSessions, readSession: async (id) => { reads += 1; return query.readSession(id); } };
  const first = await collectTokenUsage(counting, { now: NOW, timeZone: ZONE });
  const second = await collectTokenUsage(counting, { now: NOW, timeZone: ZONE });
  assert.equal(reads, 1); // 第二次直接复用缓存
  assert.equal(second.sessions, first.sessions);
  await collectTokenUsage(counting, { now: NOW, timeZone: ZONE, force: true });
  assert.equal(reads, 2); // force 跳过缓存
});

test('collectTokenUsage：按供应商与模型筛选', async () => {
  const sessions = [{ id: 's1', events: [message(0, NOW - HOUR, 10, 'opencode-go', 'glm'), message(1, NOW - HOUR, 20, 'deepseek-account', 'deepseek-v4')] }];
  resetTokenUsageCache();
  const result = await collectTokenUsage(makeQuery(sessions), { now: NOW, timeZone: ZONE, vendor: 'deepseek-account' });
  assert.equal(result.periods.day.totals.total, 20);
  assert.equal(result.periods.day.models.length, 1);
  assert.equal(result.periods.day.models[0].share, 1);
});

test('collectUsageRows：并发请求共享一次重放，失败结果不缓存', async () => {
  const sessions = [
    { id: 'a', events: [message(0, NOW - HOUR, 10)] },
    { id: 'b', events: [message(0, NOW - HOUR, 20)] },
  ];
  resetTokenUsageCache();
  let reads = 0; // 统计 readSession 被调用的次数
  const query = makeQuery(sessions);
  const counting = { listSessions: query.listSessions, readSession: async (id) => { reads += 1; return query.readSession(id); } };
  const [first, second] = await Promise.all([
    collectUsageRows(counting, { now: NOW }),
    collectUsageRows(counting, { now: NOW }),
  ]);
  assert.equal(reads, 2); // 两份会话只读一遍，并发请求共享同一次重放
  assert.equal(first.rows.length, 2); // 两次拿到的是同一批记录
  assert.equal(second.rows.length, 2);

  resetTokenUsageCache(); // 清空缓存，单独验证失败结果不会被缓存
  let failing = true; // 先让其中一个会话读失败
  const flaky = {
    listSessions: query.listSessions,
    readSession: async (id) => {
      if (failing && id === 'b') throw new Error('unreadable'); // b 暂时读失败
      return query.readSession(id);
    },
  };
  const partial = await collectUsageRows(flaky, { now: NOW });
  assert.equal(partial.sessions.failed, 1); // 部分失败照实上报
  assert.equal(partial.rows.length, 1); // 只拿到可读会话的记录
  failing = false; // 恢复读取
  const retried = await collectUsageRows(flaky, { now: NOW });
  assert.equal(retried.cached, false); // 失败结果没进缓存，必须重新扫描
  assert.equal(retried.rows.length, 2); // 重扫后补齐两边的记录
  assert.equal(retried.sessions.failed, 0);
});

test('collectTokenUsage：缓存键与节奏分析一致（日期补零）', async () => {
  const sessions = [{ id: 's1', events: [message(0, NOW - HOUR, 5)] }];
  resetTokenUsageCache();
  const query = makeQuery(sessions);
  await collectTokenUsage(query, { now: NOW, timeZone: ZONE });
  const shared = await collectUsageRows(query, { now: NOW, cacheKey: `${ZONE}|2026-12-10` });
  assert.equal(shared.cached, true); // 分析面板用同一天键值时能直接复用，不再重读日志
});

test('collectTokenUsage：指定周期时只算该周期并跳过每日趋势', async () => {
  const sessions = [{ id: 's1', events: [message(0, NOW - HOUR, 20)] }];
  resetTokenUsageCache();
  const result = await collectTokenUsage(makeQuery(sessions), { now: NOW, timeZone: ZONE, period: 'day' });
  assert.deepEqual(Object.keys(result.periods), ['day']); // 只算本日，周/月不白算
  assert.deepEqual(result.daily, []); // 气泡用不到每日趋势
  assert.equal(result.periods.day.totals.total, 20); // 本日合计仍然正确
});
