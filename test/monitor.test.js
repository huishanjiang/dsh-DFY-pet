/**
 * Host 侧监控模块的测试：文档/端点解析、快照读写、额度缓存与来源校验。
 *
 * 这里只碰纯函数与临时目录，网络一律用 stub 替换 globalThis.fetch，
 * 保证测试离线、可重复，也不会写到真实的 ~/.dsh。
 */
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'; // 历史索引注入测试需要直接写文件
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test, { after, afterEach } from 'node:test';
import {
  parseMoney, parsePricingTables, mergeModelData, diffSnapshots, parseUsagePayload,
  normalizeWebOrigin, usagePageUrl, snapshotDir, appendUsageHistory, writeUsage, readUsage,
  performUsageCheck, performCheck, fetchWithRetry, writeSnapshot, readSnapshots, pruneSnapshots,
  listSnapshotFiles, readHistory, UsageInputError, MAX_USAGE_HISTORY, USAGE_URL,
} from '../monitor.js';

const root = mkdtempSync(join(tmpdir(), 'dsh-pet-monitor-')); // 本次测试的临时根目录
after(() => rmSync(root, { recursive: true, force: true })); // 跑完整体清掉
const freshDir = () => mkdtempSync(join(root, 'case-')); // 每个用例一个独立目录

const realFetch = globalThis.fetch; // 保存真实 fetch，用例间恢复
afterEach(() => { globalThis.fetch = realFetch; }); // 每个用例结束后复原，避免互相污染

const usagePayload = { usage: { rolling: { percent: 12 }, weekly: { percent: 30 }, monthly: { percent: 50 } } }; // 标准用量响应
const okResponse = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }); // 构造 200 响应

test('parseMoney：金额、免费、无限与占位符', () => {
  assert.equal(parseMoney('$5'), 5);
  assert.equal(parseMoney('$4 → $2'), 2); // 折扣时取现价
  assert.equal(parseMoney('Free'), 0);
  assert.equal(parseMoney('Unlimited'), 'unlimited');
  assert.equal(parseMoney('-'), null);
  assert.equal(parseMoney(''), null);
});

test('parsePricingTables：配额表与 5h 请求表分别归到对应套餐', () => {
  const html = `
    <table><thead><tr><th>Model</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Monthly limit</th></tr></thead>
    <tbody><tr><td>DeepSeek V4</td><td>$1</td><td>$2</td><td>$0.1</td><td>$0.2</td><td>$100</td></tr></tbody></table>
    <table><thead><tr><th>Model</th><th>Requests per 5 hours</th></tr></thead>
    <tbody><tr><td>DeepSeek V4</td><td>1,200</td></tr></tbody></table>`;
  const parsed = parsePricingTables(html);
  assert.equal(parsed.plans.length, 3); // 始终返回三档
  assert.equal(parsed.plans[0].rows[0].monthlyLimit, 100);
  assert.equal(parsed.plans[0].rows[0].input, 1);
  assert.equal(parsed.plans[0].requests[0].fiveHour, 1200);
  assert.deepEqual(parsed.warnings, []); // 两张表都找到了
});

test('parsePricingTables：结构变化时给出警告而不是抛错', () => {
  const parsed = parsePricingTables('<html><body>no table</body></html>');
  assert.equal(parsed.plans[0].rows.length, 0);
  assert.equal(parsed.warnings.length, 2); // 配额表与请求表各缺一次提示
});

test('mergeModelData：额度优先取 API，其次文档，最后上次快照', () => {
  const docs = { plans: [{ key: 'go', label: 'Go', rows: [{ name: 'DeepSeek V4', monthlyLimit: 100 }], requests: [] }] };
  const previous = [{ id: 'deepseek-v4', quotas: { go: 1, goPlus: 42 }, requests5h: { go: 7 } }];
  const merged = mergeModelData(
    [{ id: 'deepseek-v4', name: 'DeepSeek V4', apiQuota: { go: 500, goPlus: null, goTeams: null } }],
    docs,
    previous,
  );
  assert.equal(merged[0].quotas.go, 500); // API 优先
  assert.equal(merged[0].quotas.goPlus, 42); // 文档没有该档就沿用上次
  assert.equal(merged[0].quotas.goTeams, null); // 三处都没有就是 null
  assert.equal(merged[0].requests5h.go, 7);
  assert.equal(merged[0].quotaSource, 'api');
});

test('diffSnapshots：首次是基线，之后区分新增/移除/改动', () => {
  const next = { models: [{ id: 'a', name: 'A', input: 2, quotas: { go: 100 } }, { id: 'b', name: 'B' }] };
  assert.equal(diffSnapshots(null, next).baseline, true);
  const previous = { models: [{ id: 'a', name: 'A', input: 1, quotas: { go: 50 } }, { id: 'c', name: 'C' }] };
  const diff = diffSnapshots(previous, next);
  assert.equal(diff.baseline, false);
  assert.deepEqual(diff.added.map((item) => item.id), ['b']);
  assert.deepEqual(diff.removed.map((item) => item.id), ['c']);
  assert.equal(diff.changed[0].changes.length, 2); // 价格与额度各一条
});

test('parseUsagePayload：百分比收敛到 0-100，非法重置时间置空', () => {
  const parsed = parseUsagePayload({ usage: { rolling: { percent: 120 }, weekly: { percent: -5 }, monthly: { percent: 50, status: 'rate-limited', resetsAt: 'not-a-date' } } });
  assert.equal(parsed.windows.rolling.percent, 100);
  assert.equal(parsed.windows.rolling.remaining, 0);
  assert.equal(parsed.windows.weekly.remaining, 100);
  assert.equal(parsed.windows.monthly.limited, true);
  assert.equal(parsed.windows.monthly.resetsAt, null);
});

test('normalizeWebOrigin：只接受安全的自定义来源', () => {
  assert.equal(normalizeWebOrigin(''), null);
  assert.equal(normalizeWebOrigin('https://relay.example.com/api?x=1'), 'https://relay.example.com');
  assert.equal(normalizeWebOrigin('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
  assert.equal(normalizeWebOrigin('https://console.opencode.ai'), 'https://opencode.ai'); // 旧域名改写
  assert.throws(() => normalizeWebOrigin('http://relay.example.com'), UsageInputError); // 远程必须 https
  assert.throws(() => normalizeWebOrigin('https://10.0.0.1'), UsageInputError); // 内网地址
  assert.throws(() => normalizeWebOrigin('https://192.168.1.9'), UsageInputError);
  assert.throws(() => normalizeWebOrigin('ftp://relay.example.com'), UsageInputError);
  assert.throws(() => normalizeWebOrigin('https://user:pass@relay.example.com'), UsageInputError);
  assert.equal(usagePageUrl(null), 'https://opencode.ai/console');
});

test('snapshotDir：相对 DSH_HOME 会被忽略，绝对路径才采用', () => {
  const saved = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = 'relative/dir';
    assert.ok(snapshotDir().endsWith('opencode-go-models-snapshots'));
    assert.ok(!snapshotDir().includes('relative'));
    process.env.DSH_HOME = join(root, 'dsh-home');
    assert.equal(snapshotDir(), join(root, 'dsh-home', 'opencode-go-models-snapshots'));
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = saved;
  }
});

test('appendUsageHistory：间隔太短不记，超出上限只留最近的', () => {
  const base = [{ at: 1_000 }];
  assert.equal(appendUsageHistory(base, { at: 30_000 }).length, 1); // 不足一分钟
  assert.equal(appendUsageHistory(base, { at: 61_000 }).length, 2); // 超过一分钟
  const many = Array.from({ length: MAX_USAGE_HISTORY + 5 }, (_, index) => ({ at: index }));
  assert.equal(appendUsageHistory(many, { at: 10_000_000 }).length, MAX_USAGE_HISTORY);
});

test('writeUsage / readUsage：紧凑写入并能读回', async () => {
  const dir = freshDir();
  await writeUsage({ windows: { rolling: { percent: 1 } }, fetchedAt: new Date().toISOString(), history: [] }, dir);
  const raw = readFileSync(join(dir, 'usage.json'), 'utf8');
  assert.ok(!raw.includes('\n'), '不带缩进，避免每次刷新都写一大坨');
  assert.equal((await readUsage(dir)).windows.rolling.percent, 1);
  assert.equal(await readUsage(freshDir()), null); // 目录里没有文件时返回 null
});

test('fetchWithRetry：调用方取消后不再重试，普通失败仍重试', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchWithRetry('https://example.com', { signal: controller.signal }, { retries: 3, timeoutMs: 200 }));
  assert.equal(calls, 1); // 取消后立刻收手
  calls = 0;
  await assert.rejects(fetchWithRetry('https://example.com', {}, { retries: 1, timeoutMs: 200 }));
  assert.equal(calls, 2); // 一次首试加一次重试
});

test('fetchWithRetry：响应体读取也受超时约束并可重试', async () => {
  let calls = 0; // 实际发起的请求次数
  globalThis.fetch = async (url, options) => {
    calls += 1; // 记录本次尝试
    return { // 模拟响应头立即返回、响应体一直卡住的响应
      status: 200, // 非可重试状态
      ok: true, // 头部状态正常
      body: null, // 没有可主动取消的原始流
      text: () => new Promise((resolve, reject) => { // 响应体要等取消信号才结束
        if (options.signal.aborted) { reject(new Error('body aborted')); return; } // 已取消就不再挂监听
        options.signal.addEventListener('abort', () => reject(new Error('body aborted')), { once: true }); // 到点由超时控制器中止响应体
      }),
    };
  };
  await assert.rejects(fetchWithRetry('https://example.com', {}, { retries: 1, timeoutMs: 15, readText: true }), /body aborted/); // 响应体卡住必须超时失败
  assert.equal(calls, 2, '响应头成功但响应体超时也应触发重试'); // 首试加一次重试都发生了
});

test('performUsageCheck：未确认的自定义来源不能使用已保存的 Key', async () => {
  const dir = freshDir();
  const custom = 'https://relay.example.com/usage';
  globalThis.fetch = async () => okResponse(usagePayload);
  await assert.rejects(performUsageCheck({ dir, apiKey: 'sk-saved', usageUrl: custom }), UsageInputError);
  const first = await performUsageCheck({ dir, apiKey: 'sk-typed', explicitKey: true, usageUrl: custom }); // 用户现填 Key，视为确认
  assert.equal(first.source, 'custom');
  const second = await performUsageCheck({ dir, apiKey: 'sk-saved', usageUrl: custom }); // 确认过之后才能复用已保存的 Key
  assert.equal(second.source, 'custom');
  assert.equal(second.windows.rolling.percent, 12);
});

test('performUsageCheck：官方来源不需要确认，失败时回退上次读数', async () => {
  const dir = freshDir();
  globalThis.fetch = async () => okResponse(usagePayload);
  const ok = await performUsageCheck({ dir, apiKey: 'sk-saved' });
  assert.equal(ok.source, 'official');
  assert.equal(ok.pageUrl, 'https://opencode.ai/console');
  globalThis.fetch = async () => new Response('boom', { status: 500 });
  const fallback = await performUsageCheck({ dir, apiKey: 'sk-saved' });
  assert.equal(fallback.stale, true); // 本次失败，展示上次结果
  assert.ok(fallback.errors.length > 0);
});

test('writeSnapshot / readSnapshots / pruneSnapshots：原子写入并按上限修剪', async () => {
  const dir = freshDir();
  const at = new Date('2026-12-10T06:00:00.000Z');
  const snapshot = (index) => ({ version: 1, checkedAt: at.toISOString(), baseline: false, counts: {}, diff: { added: [], removed: [], changed: [] }, warnings: [String(index)], models: [] });
  const first = await writeSnapshot(snapshot(1), dir);
  const second = await writeSnapshot(snapshot(2), dir);
  assert.notEqual(first, second); // 同一毫秒也不互相覆盖
  assert.equal((await listSnapshotFiles(dir)).length, 2);
  assert.equal((await readSnapshots(dir, 1)).length, 1);
  await pruneSnapshots(dir, 1);
  assert.equal((await listSnapshotFiles(dir)).length, 1);
});

test('readHistory：优先读轻量索引，索引缺失时回退整份快照', async () => {
  const dir = freshDir();
  const at = new Date('2026-12-10T06:00:00.000Z'); // 固定检查时间
  const snapshot = (index) => ({
    version: 1, // 快照格式版本
    checkedAt: new Date(at.getTime() + index * 1000).toISOString(), // 递增时间保证顺序
    baseline: index === 0, // 第一条是基线
    counts: { added: index, removed: 0, changed: 0, total: 1 }, // 数量摘要
    diff: { added: [{ id: `m${index}`, name: `M${index}` }], removed: [], changed: [] }, // 差异详情
    warnings: [], // 无警告
    models: [], // 模型列表无关紧要
  });
  await writeSnapshot(snapshot(0), dir);
  await writeSnapshot(snapshot(1), dir);
  const rawHistory = readFileSync(join(dir, 'history.json'), 'utf8');
  assert.ok(!rawHistory.includes('\n')); // 索引紧凑写入
  const files = await listSnapshotFiles(dir);
  assert.ok(!readFileSync(join(dir, files[0]), 'utf8').includes('\n')); // 快照也紧凑写入
  const history = await readHistory(20, dir);
  assert.equal(history.length, 2); // 两次检查都在索引里
  assert.equal(history[0].counts.added, 1); // 最新一条排在最前
  assert.deepEqual(history[1].added[0], { id: 'm0', name: 'M0' });
  rmSync(join(dir, 'history.json')); // 模拟旧版本目录没有索引
  const fallback = await readHistory(20, dir);
  assert.equal(fallback.length, 2); // 索引缺失时从整份快照回退读出
  assert.equal(fallback[0].counts.added, 1);
});

test('readHistory：索引漏掉快照时自动重建，后续写入也补齐漏项', async () => {
  const dir = freshDir(); // 独立目录，避免影响其他用例
  const at = new Date('2026-12-10T06:00:00.000Z'); // 固定检查时间
  const snapshot = (index) => ({ // 造一份只保留差异摘要的快照
    version: 1, // 快照格式版本
    checkedAt: new Date(at.getTime() + index * 1000).toISOString(), // 递增时间保证顺序
    baseline: index === 0, // 第一条是基线
    counts: { added: index, removed: 0, changed: 0, total: 1 }, // 数量摘要
    diff: { added: [], removed: [], changed: [] }, // 差异详情
    warnings: [], // 无警告
    models: [], // 模型列表无关紧要
  });
  await writeSnapshot(snapshot(0), dir); // 写出第一份快照与索引
  const staleIndex = readFileSync(join(dir, 'history.json'), 'utf8'); // 记住只包含第一份快照的旧索引
  await writeSnapshot(snapshot(1), dir); // 写出第二份快照并更新索引
  writeFileSync(join(dir, 'history.json'), staleIndex); // 模拟写完快照后、更新索引前进程退出
  const healed = await readHistory(20, dir); // 读取历史时应发现索引与磁盘不一致并重建
  assert.equal(healed.length, 2, '漏掉的快照应从磁盘补回'); // 两份都应返回
  assert.equal(healed[0].counts.added, 1); // 最新一条排在最前
  writeFileSync(join(dir, 'history.json'), staleIndex); // 再次模拟崩溃后的旧索引
  await writeSnapshot(snapshot(2), dir); // 不先读历史，直接写第三份快照
  const afterWrite = await readHistory(20, dir); // 下一次读取应包含 0/1/2 三份
  assert.deepEqual(afterWrite.map((item) => item.counts.added), [2, 1, 0], '增量写入也要检测中间缺失并重建'); // 中间漏掉的第二份不能被跳过
});

test('performCheck：模型与文档并行抓取', async () => {
  const dir = freshDir(); // 独立目录存放快照
  let releaseModels; // 放行模型请求的回调
  const modelsGate = new Promise((resolve) => { releaseModels = resolve; }); // 模型请求等文档请求先启动
  globalThis.fetch = async (url) => {
    if (String(url).includes('models')) { // 模型端点
      await modelsGate; // 串行实现下文档请求永远不启动，这里会一直等
      return okResponse([{ id: 'deepseek-v4', name: 'DeepSeek V4' }]); // 返回一个可用模型
    } // 结束模型分支
    releaseModels(); // 文档请求已启动，放行模型请求
    return new Response('<html><body></body></html>', { status: 200 }); // 返回可解析的空文档
  };
  let timer = null; // 防止实现退化为串行时测试永久挂起
  const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('模型与文档仍串行执行')), 500); }); // 超时即失败
  try { // 确保超时定时器一定会被清掉
    const result = await Promise.race([performCheck({ apiKey: 'sk-test', dir }), timeout]); // 两边并行时会在超时前完成
    assert.equal(result.ok, true); // 检查正常完成
    assert.equal(result.models[0].id, 'deepseek-v4'); // 模型数据照常合并
  } finally { // 结束竞速清理
    clearTimeout(timer); // 清掉超时定时器
  } // 结束清理
});

test('performCheck：合并端点与文档，并把快照落盘', async () => {
  const dir = freshDir();
  const models = [{ id: 'deepseek-v4', name: 'DeepSeek V4', go: { monthly_usage: { go: 500, 'go-plus': 800 } }, cost: { text: { input: { price: 1 }, output: { price: 2 } } } }];
  const docs = `<table><thead><tr><th>Model</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Monthly limit</th></tr></thead>
    <tbody><tr><td>DeepSeek V4</td><td>$1</td><td>$2</td><td>$0.1</td><td>$0.2</td><td>$100</td></tr></tbody></table>`;
  globalThis.fetch = async (url) => (String(url).includes('models') ? okResponse(models) : new Response(docs, { status: 200 }));
  const result = await performCheck({ apiKey: 'sk-test', dir });
  assert.equal(result.ok, true);
  assert.equal(result.baseline, true); // 第一次没有上次快照
  assert.equal(result.models[0].quotas.go, 500); // API 额度优先
  assert.equal(result.models[0].quotas.goPlus, 800);
  assert.equal(readdirSync(dir).filter((name) => name.startsWith('snapshot-')).length, 1);
  const status = await readSnapshots(dir, 1);
  assert.equal(status[0].models[0].id, 'deepseek-v4');
});
