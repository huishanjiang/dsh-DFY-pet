/**
 * 「记忆」层测试：一部分直接验证 client.js 里的纯函数，一部分把宠物真正渲染成 DOM，
 * 渲染部分走「双击开聊 → 标题栏显示记忆条数」这条能看到结果的链路。
 *
 * 纯函数部分从源码里切出来求值（与 pet-events 同样的做法），保证测的就是线上那份代码。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');
const liveHarnesses = new Set(); // 本次测试创建过的沙箱收尾函数，用例结束后统一调用
afterEach(() => { for (const dispose of liveHarnesses) dispose(); liveHarnesses.clear(); }); // 每个用例结束就掐断定时器，避免测试进程卡着不退出


// ---- 纯函数：从源码里切出来 ----
const CONSTANTS = ['MEMORY_MAX_ITEMS', 'MEMORY_MAX_TEXT', 'MEMORY_MAX_KEY', 'MEMORY_TTL_MS', 'MEMORY_INJECT_PER_TURN', 'MEMORY_MARK_OPEN', 'INTENT_KEYS', 'INTENT_KEY_LABELS']; // 解析器依赖允许键清单，标记扫描依赖开头常量
const FUNCTIONS = ['isPlainObject', 'memoryText', 'memoryKey', 'memoryFallbackKey', 'normalizeMemoryItem', 'normalizeMemoryStore', 'mergeMemory', 'removeMemory', 'findMemoryMarks', 'extractMemory', 'memoryItemsFor', 'renderMemoryRules', 'renderMemory', 'hasCjk', 'isRememberRequest', 'memoryFromUtterance', 'memoryText', 'memoryKey', 'parseIntent', 'buildIntentPrompt', 'applyParams'];

function sliceConstant(name) { // 顶层常量的完整一行
  const start = source.indexOf(`    const ${name} = `);
  assert.ok(start >= 0, `找不到常量 ${name}`);
  const end = source.indexOf('\n', start); // 常量都独占一行，行尾注释不算内容
  const line = source.slice(source.lastIndexOf('\n', end - 1) + 1, end).replace(/\/\/.*$/, '').trim(); // 切出本行并去掉「//」注释
  const value = line.endsWith(';') ? line.slice(0, -1) : line; // 去掉结尾分号，避免整段以分号开头变成空语句
  return value.replace(`const ${name} = `, `const ${name} = `); // 原样返回声明
}
function sliceFunction(name) { // 顶层函数：按花括号配平取出整段
  const start = source.indexOf(`    function ${name}(`);
  assert.ok(start >= 0, `找不到函数 ${name}`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && (depth -= 1) === 0) return source.slice(start, i + 1);
  }
  throw new Error(`函数 ${name} 没有闭合`);
}
const pure = new Function(`${[...CONSTANTS.map(sliceConstant), ...FUNCTIONS.map(sliceFunction)].join('\n')}
  return { ${[...CONSTANTS, ...FUNCTIONS].join(', ')} };`)();
const { normalizeMemoryStore, mergeMemory, extractMemory, renderMemory, memoryItemsFor, isRememberRequest, memoryFromUtterance, parseIntent, buildIntentPrompt, MEMORY_INJECT_PER_TURN, MEMORY_TTL_MS } = pure;
const NOW = 1_800_000_000_000; // 固定时间，不受系统时钟影响
const MEMORY_KEY = 'dsh.deepseek-pet.chat.memory'; // 与实现一致的本地键

test('记忆：坏数据不炸，非法条目丢弃', () => {
  assert.deepEqual(normalizeMemoryStore(null, NOW), { version: 1, items: [] });
  assert.deepEqual(normalizeMemoryStore({ items: [null, 1, { text: '' }, { key: 'a' }] }, NOW), { version: 1, items: [] });
});

test('记忆：同键保留最新，过期清理，未来时间被夹回', () => {
  const store = normalizeMemoryStore({ items: [
    { key: 'name', text: '旧称呼', updatedAt: NOW - 5000 },
    { key: 'name', text: '新称呼', updatedAt: NOW - 1000 },
    { key: 'old', text: '太旧了', updatedAt: NOW - MEMORY_TTL_MS - 1 },
    { key: 'future', text: '时钟漂移', updatedAt: NOW + 1000 },
  ] }, NOW);
  assert.deepEqual(store.items.map((item) => item.text), ['时钟漂移', '新称呼']);
  assert.equal(store.items[0].updatedAt, NOW);
});

test('记忆：改说法才算变化，原样重复不弹「记住了」', () => {
  const first = mergeMemory({ items: [] }, [{ key: 'name', text: '叫我阿鱼' }], NOW);
  assert.equal(first.changed, true);
  assert.equal(mergeMemory(first.store, [{ key: 'name', text: '叫我阿鱼' }], NOW + 1).changed, false);
  assert.equal(mergeMemory(first.store, [{ key: 'name', text: '还是叫用户吧' }], NOW + 2).changed, true);
});

test('记忆：从回复里剥掉标记，正文不残留', () => {
  const result = extractMemory({ items: [] }, '好呀，以后先给结论。\n[memory:{"key":"reply-style","text":"先给结论再展开"}]\n再补充一句。', NOW);
  assert.equal(result.text, '好呀，以后先给结论。\n再补充一句。');
  assert.equal(result.store.items.length, 1);
  assert.equal(result.changed, true);
  assert.ok(!extractMemory({ items: [] }, '没事[memory:{坏掉的}]', NOW).text.includes('[memory'));
});

test('记忆：正文里带方括号的标记也能剥掉，坏标记照样不残留', () => {
  const withBrackets = extractMemory({ items: [] }, '好。\n[memory:{"key":"reply-style","text":"用 [重点] 标出结论"}]\n完。', NOW);
  assert.equal(withBrackets.text, '好。\n完。'); // 正文里出现 [] 不能被当成标记结尾，否则标记会整段漏到气泡里
  assert.equal(withBrackets.keys[0].text, '用 [重点] 标出结论');
  const broken = extractMemory({ items: [] }, '行。\n[memory:{"key":"a","text":"没写完"}\n', NOW); // 少了收尾方括号
  assert.ok(!broken.text.includes('[memory'), '坏标记也要从正文里删掉');
  assert.equal(broken.dropped, 1, '截断的标记也算一次没记上，用户至少要被告知'); // 半截标记既不记入记忆，也不留在正文里
  const cutJson = extractMemory({ items: [] }, '行。\n[memory:{"key":"a","text":"连花括号都没闭', NOW); // 输出被 max-tokens 截断在 JSON 中间
  assert.ok(!cutJson.text.includes('[memory'), '连 JSON 都没闭合的标记也不能露出来'); // 模糊测试发现的漏网场景
  assert.equal(cutJson.dropped, 1, '截断的 JSON 同样要算一次没记上'); // 让调用方提示「这次没记下」
  const badJson = extractMemory({ items: [] }, '行。[memory:{坏掉的}]', NOW);
  assert.equal(badJson.dropped, 1); // 成对但解析失败：调用方据此提示「这次没记下」
});

test('语义解析：键不规范但正文有效时，按正文生成稳定键而不是整个丢掉', () => {
  const parsed = parseIntent('{"remember":true,"key":"称呼","text":"称呼用户为老板"}'); // 中文键会被规范化清空
  assert.equal(parsed.remember, true); // 仍然算解析成功
  assert.ok(parsed.key.startsWith('note-'), `中文键应回落到正文哈希键，实际 ${parsed.key}`); // 不同正文不会再共用 note
  assert.notEqual(parseIntent('{"remember":true,"key":"称呼","text":"回答轻松一点"}').key, parsed.key); // 两条不同偏好拿到不同的键，才不会被覆盖
  assert.equal(parseIntent('{"remember":true,"key":"","text":""}'), null); // 正文为空才算真没解析出来
});

test('记忆：空记忆也带上写入规则，否则她永远学不会记', () => {
  const text = renderMemory({ items: [] }, NOW); // 一条都没记住
  assert.ok(text.includes('[memory:{"key"')); // 标记格式必须在
  assert.ok(text.includes('还没有记住任何偏好')); // 清单为空时给一句说明
  assert.ok(text.includes('标记格式')); // 必须给出标记格式
  assert.ok(renderMemory({ items: [] }, NOW, false, true).includes('本轮必须执行')); // 被要求记住时追加硬指令
  assert.ok(!text.includes('本轮必须执行')); // 没被要求时不硬要求，免得每轮都写标记
});

test('记忆：注入条目有上限，必记条目优先占名额', () => {
  const items = Array.from({ length: MEMORY_INJECT_PER_TURN + 6 }, (_, index) => ({ key: `k${index}`, text: `偏好 ${index}`, updatedAt: NOW - index })); // 越靠后越旧
  items.push({ key: 'pinned', text: '用户亲手写的那条', updatedAt: NOW - 999999, pinned: true }); // 很旧但标记了必记
  const picked = memoryItemsFor({ items }, NOW, true); // 挑本轮注入的条目
  assert.equal(picked.length, MEMORY_INJECT_PER_TURN); // 条数受上限约束
  assert.equal(picked[0].key, 'pinned', '必记条目必须排在最前'); // 不会被自动条目挤掉
  assert.equal(memoryItemsFor({ items }, NOW, false).length, MEMORY_INJECT_PER_TURN); // 普通模式同样限数
});

// ---- 渲染链路 ----
function makeNode(tag) { // 够用的极简 DOM
  const node = {
    tag, children: [], parentNode: null, attributes: {}, style: {}, listeners: {},
    focus() {}, // 弹窗打开时会聚焦新增输入框，桩里给个空实现
    appendChild(child) { node.children.push(child); if (child !== null && typeof child === 'object') child.parentNode = node; return child; }, // 记录父节点
    removeChild(child) { const at = node.children.indexOf(child); if (at >= 0) node.children.splice(at, 1); child.parentNode = null; return child; }, // 摘除
    addEventListener(type, fn) { node[type + 'Listeners'] = [...(node[type + 'Listeners'] ?? []), fn]; }, // 原生监听落到独立表，避免和 React 合成事件混在一起
    removeEventListener(type, fn) { node[type + 'Listeners'] = (node[type + 'Listeners'] ?? []).filter((item) => item !== fn); }, // 移除原生监听
    removeEventListener() {}, // 无操作
    get parentElement() { return node.parentNode ?? null; }, // 轮询要靠它上溯
    descendants() { const out = []; const walk = (n) => { for (const c of n.children) { if (c !== null && typeof c === 'object' && typeof c.tag === 'string') { out.push(c); walk(c); } } }; walk(node); return out; }, // 扁平后代
    querySelectorAll() { return node.descendants(); }, // 全量
    querySelector(sel) { return node.descendants().find((n) => (sel === '.dspet-memory' ? hasClass(n, 'dspet-memory') : sel === '.dspet-memory-add input' ? hasClass(n, 'dspet-memory-key') : false)) ?? null; }, // 服务记忆弹窗的定位与聚焦
    contains(target) { return node === target || node.descendants().includes(target); }, // 点击是否落在内部
    get textContent() { return node.children.map((c) => (typeof c === 'string' ? c : c.textContent ?? '')).join(''); }, // 文本
  };
  return node;
}
function hasClass(node, cls) { return (node.attributes.class ?? '').split(' ').includes(cls); }
const rootRef = []; // 模块级：ref → 节点，委托给 mount 记录；每帧开始前清空
function mount(vnode, parent) { // 把 h() 的虚拟树落成节点
  if (vnode === null || vnode === undefined || vnode === false || vnode === true) return;
  if (typeof vnode === 'string' || typeof vnode === 'number') { parent.appendChild(String(vnode)); return; }
  if (Array.isArray(vnode)) { for (const child of vnode) mount(child, parent); return; }
  if (typeof vnode.type === 'function') { mount(vnode.type(vnode.props), parent); return; }
  const node = makeNode(typeof vnode.type === 'string' ? vnode.type : String(vnode.type));
  if (vnode.props && typeof vnode.props.ref === 'object' && vnode.props.ref !== null) rootRef.push({ ref: vnode.props.ref, node }); // 记下 ref 对应的节点
  for (const [key, value] of Object.entries(vnode.props ?? {})) {
    if (key === 'key' || key === 'ref') continue;
    if (key === 'className') node.attributes.class = value;
    else if (/^on[A-Z]/.test(key)) node.listeners[key.slice(2).toLowerCase()] = value;
    else node.attributes[key] = value;
  }
  for (const child of vnode.children) mount(child, node);
  parent.appendChild(node);
}
function textOf(node) { return node.textContent; }

function createHarness(options = {}) { // 搭一个最小环境把 Pet 跑起来
  const scope = makeNode('div'); // 主界面容器
  const body = makeNode('body'); // 文档根：被挪到 body 下的弹窗会挂在这里
  body.appendChild(scope); // 与真实页面一样，主界面在 body 里
  // 4 条集成用例需要的桩能力：指令型 prompt 自动回复、显式返回模型条目、可选投影
  const registry = { ...(options.storage ?? {}) };
  const sent = [];
  const pending = [];
  const replied = [];
  const timers = [];
  let timerSeq = 0;
  const window = {
    innerWidth: 1280, innerHeight: 800, document: { visibilityState: 'visible', querySelector: () => null },
    localStorage: { getItem: (k) => (k in registry ? registry[k] : null), setItem: (k, v) => { registry[k] = v; }, removeItem: (k) => { delete registry[k]; } },
    listeners: {},
    addEventListener(type, fn) { (window.listeners[type] ??= []).push(fn); }, removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const effects = [];
  const refs = [];
  const slots = [];
  const cleanups = new Map(); // 每个 effect 槽位的清理函数：真实 React 重跑前会先调用上一次的，这里照做才不会积压定时器
  let cursor = 0;
  let rerender = () => {};
  const useState = (initial) => { const at = cursor++; if (!(at in refs)) refs[at] = typeof initial === 'function' ? initial() : initial; return [refs[at], (next) => { const value = typeof next === 'function' ? next(refs[at]) : next; if (Object.is(value, refs[at])) return; refs[at] = value; rerender(); }]; };
  const useRef = (initial) => { const at = cursor++; if (!(at in refs)) refs[at] = { current: initial }; return refs[at]; };
  const useEffect = (fn, deps) => { const at = cursor++; const prev = slots[at]; const changed = !prev || !deps || deps.some((d, i) => d !== prev.deps?.[i]); slots[at] = { deps }; if (!changed) return; const previous = cleanups.get(at); cleanups.delete(at); if (typeof previous === 'function') { try { previous(); } catch (error) { /* 上一次清理失败也要继续跑新的一次 */ } } effects.push({ at, fn }); }; // 依赖变化时先清理旧的 effect，避免监听与定时器越叠越多
  const refsToAttach = [];
  const React = { useState, useRef, useEffect, useLayoutEffect: useEffect, Fragment: 'Fragment', createElement: (type, props, ...children) => { if (props && typeof props.ref === 'object' && props.ref !== null && typeof type === 'string') refsToAttach.push(props.ref); return { type, props: props ?? {}, children: children.flat() }; } };
  let loaded = null;
  let moduleExports = null;
  window.__ModuleLoader__ = { load: (r) => { loaded = r; } };
  const documentListeners = {};
  const context = {
    window, document: { body: makeNode('body'), querySelector: () => null, visibilityState: 'visible', addEventListener(type, fn) { (documentListeners[type] ??= []).push(fn); }, removeEventListener() {} }, console,
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, ms }); const timer = setTimeout(() => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) timers.splice(at, 1); fn(); }, ms); timers[timers.length - 1].real = timer; return id; }, clearTimeout: (id) => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) { clearTimeout(timers[at].real); timers.splice(at, 1); } },
    setInterval: (fn, ms) => { const id = ++timerSeq; const real = setInterval(fn, ms); timers.push({ id, real }); return id; }, // 登记真实句柄，便于清理
    clearInterval: (id) => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) { clearInterval(timers[at].real); timers.splice(at, 1); } }, // 真的掐断定时间隔，避免测试跑完进程挂着
    Math, JSON, Intl, URL, AbortSignal, Date, Promise, // 基础全局
  }; // 结束沙箱全局
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'client.js' });
  let component = null;
  // 只伪造 apply 里真正会用到的方法：模型目录、会话创建/选择/提示/等待/改名/投影
  const catalogModels = (options.models ?? [{ provider: 'deepseek-account', model: 'deepseek-v4', label: 'deepseek-v4' }]).map((item) => ({ ...item, key: `${item.provider}::${item.model}`, id: item.model, name: item.label ?? item.model }));
  const exports = loaded.factory(() => React);
  moduleExports = exports;
  assert.equal(typeof exports.apply, 'function', '模块导出里没有 apply');
  exports.apply({
    effect: (fn) => fn(), locale: { bind: () => (key) => `[${key}]`, register: () => () => {}, subscribe: () => () => {} },
    slots: { inject: (n, fn) => fn(), register: (m, c) => { component = c; } },
    remote: {
      models: { // 0.3 起模型目录由 models 远端命名空间提供
        catalog: async () => ({ ok: true, value: { routableProviders: [...new Set(catalogModels.map((m) => m.provider))], groups: [...new Set(catalogModels.map((m) => m.provider))].map((id) => ({ id, name: id, models: catalogModels.filter((m) => m.provider === id) })), failures: [] } }),
      },
      session: {
      create: async ({ sessionId }) => ({ ok: true, value: { sessionId } }),
      selectModel: async ({ provider, model }) => ({ ok: true, value: { selected: { provider, model } } }),
      state: async () => ({ ok: true, value: { cursor: 0 } }),
      projections: async () => (options.projections ? options.projections() : { ok: false, error: { code: 'none', message: 'no projections' } }),
      prompt: async (request) => { const text = request.content.map((c) => c.text).join(''); sent.push(text); const isIntent = text.includes('语义解析器'); const reply = isIntent && options.intentReply !== undefined ? options.intentReply : (options.replyText ?? '好的'); replied.push({ isIntent, reply, requestId: request.requestId }); return { ok: true }; }, // 按请求顺序记下本轮该回什么，wait 每次只消费一条，解析请求与主回复才不会串线
      wait: async () => { const next = replied.shift() ?? { reply: '好的' }; return { ok: true, value: { reason: 'idle', state: { pendingInput: [] }, output: { records: [{ event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: next.reply }] } } } }] } } }; }, // 每条 prompt 对应一轮 wait，跨轮取用才不会在停用记忆时返回错轮的回复
      rename: async () => ({ ok: true }),
    } },
  });
  assert.equal(typeof component, 'function', 'Pet 组件没有注册');
  const render = () => {
    cursor = 0;
    rootRef.length = 0; // 清掉上一帧的 ref 记录
    const tree = component({ t: (key) => `[${key}]` });
    for (let i = scope.children.length - 1; i >= 0; i -= 1) if (hasClass(scope.children[i], 'dspet-root')) scope.children.splice(i, 1); // 只摘掉桌宠子树
    mount(tree, scope);
    const toRun = effects.splice(0); // 本帧要跑的 effect
    refsToAttach.splice(0).forEach((ref) => { ref.current = rootRef.find((entry) => entry.ref === ref)?.node ?? ref.current; }); // 第一次渲染：React 在挂载后立刻回填 ref
    toRun.forEach(({ at, fn }) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.set(at, cleanup); }); // 跑 effect 并记下它返回的清理函数（真实 React 里 ref 是渲染阶段赋的，这里放在 effect 前就够了）
    refsToAttach.splice(0).forEach((ref) => { ref.current = rootRef.find((entry) => entry.ref === ref)?.node ?? ref.current; }); // 之后的函数组件渲染发生在 effect 之前，所以 effect 结束后再补一次
    return new Promise((resolve) => setTimeout(resolve, 0)); // 让组件排进微任务的收尾动作先跑完（真实浏览器里它们在渲染后立刻执行）
  };
  rerender = render;
  render();
  const root = () => scope.children.find((c) => hasClass(c, 'dspet-root')) ?? null;
  const byClass = (cls) => (root()?.descendants() ?? []).filter((n) => hasClass(n, cls));
  const dispose = () => { // 收尾：执行 effect 清理并掐断沙箱里剩下真实定时器，否则进程会一直挂着不退出
    for (const cleanup of cleanups.values()) { try { cleanup(); } catch (error) { /* 清理失败不影响退出 */ } } // 逐个执行 effect 清理
    cleanups.clear(); // 清掉已执行的清理
    for (const timer of timers.splice(0)) { try { clearTimeout(timer.real); } catch (error) { /* 忽略 */ } } // Node 的 clearTimeout 对 interval 句柄同样有效
  }; // 结束收尾
  liveHarnesses.add(dispose); // 交给 afterEach 统一收尾，测试自己不用关心
  return { registry, root, byClass, render, body: () => body, scope: () => scope, globalListeners: () => window.listeners, documentListeners: () => documentListeners, sent: () => sent }; // 暴露断言需要的入口
}


test('渲染：预置的记忆会在标题栏显示条数', async () => {
  const items = [{ key: 'a', text: '甲', updatedAt: NOW }, { key: 'b', text: '乙', updatedAt: NOW }]; // 两条记忆
  const h = createHarness({ storage: { [MEMORY_KEY]: JSON.stringify({ items }) } }); // 构造时就带上存储内容，等价于上次访问留下的数据
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 打开对话面板
  await h.render(); // 面板出现
  const [memoryButton] = h.byClass('dspet-chat-model-btn'); // 记忆按钮
  assert.ok(textOf(memoryButton).includes('2'), `按钮应显示 2，实际 ${textOf(memoryButton)}`); // 条数来自本地存储
});

/** 打开对话面板并点开记忆弹窗，返回 harnees 与弹窗 DOM。 */
async function openMemoryDialog(h) {
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 打开对话面板
  await h.render(); // 面板出现
  h.byClass('dspet-chat-model-btn')[0].listeners.click(); // 点记忆按钮
  await h.render(); // 弹窗出现
  return h.scope().descendants().find((n) => hasClass(n, 'dspet-modal')) ?? null; // 弹窗节点（就挂在面板子树里）
}

test('记忆弹窗：点输入框不关，点遮罩空白处才关', async () => {
  const items = [{ key: 'tone', text: '回答简短一点', updatedAt: NOW }]; // 先有一条记忆
  const h = createHarness({ storage: { [MEMORY_KEY]: JSON.stringify({ items }) } }); // 预置存储
  const layer = await openMemoryDialog(h); // 打开弹窗
  assert.ok(layer !== null, '点了记忆按钮却没出现弹窗'); // 弹窗必须存在
  const input = layer.descendants().find((n) => n.tag === 'input'); // 弹窗里的输入框
  assert.ok(input !== undefined, '弹窗里应有输入框'); // 内容在位
  // 面板在 window 捕获阶段判断「点外面」，而记忆弹窗是面板的兄弟节点：真实浏览器里捕获阶段的听先于弹窗事件触发，
  // 所以这里不能只把合成事件直接投给全局监听（真实的 target 已有正确的祖先链，面板靠 memoryElRef 认出「在弹窗里」），
  // 改为直接驱动弹窗遮罩自己的 pointerdown —— 它只在 target 等于遮罩本身时才关闭，点输入框必须留着。
  assert.notEqual(layer, null, '打开后弹窗应当在场'); // 前置条件：打开期间没有被任何关闭分支误触
  let alive = layer; // 当前树里的弹窗
  alive.listeners.pointerdown({ target: input, currentTarget: alive, stopPropagation() {} }); // 点输入框：事件从弹窗内部冒到遮罩（真实 React 会把 currentTarget 设为挂监听的节点，桩里手动补上）
  await h.render(); // 按真实行为重渲染
  alive = h.scope().descendants().find((n) => hasClass(n, 'dspet-modal')) ?? null; // 重新拿现树里的弹窗
  assert.notEqual(alive, null, '点输入框不该关掉弹窗'); // 回归点：输入框子节点不是遮罩本身，不能走关闭分支
  alive.listeners.pointerdown({ target: alive, currentTarget: alive, stopPropagation() {} }); // 点遮罩空白处
  await h.render(); // 按真实行为重渲染
  assert.equal(h.scope().descendants().filter((n) => hasClass(n, 'dspet-modal')).length, 0, '点遮罩空白处应该关闭弹窗'); // 保留原来的关闭方式
});

test('记忆弹窗：Escape 只关弹窗，面板留着', async () => {
  const h = createHarness(); // 最小运行环境
  await openMemoryDialog(h); // 打开弹窗
  assert.notEqual(h.scope().descendants().find((n) => hasClass(n, 'dspet-modal')), null, '弹窗没有出现'); // 前提成立
  for (const listener of h.globalListeners().keydown ?? []) listener({ key: 'Escape' }); // 面板挂在 window 上的全局按键
  await h.render(); // 按真实行为重渲染
  assert.equal(h.scope().descendants().filter((n) => hasClass(n, 'dspet-modal')).length, 0, 'Escape 应该关闭弹窗'); // 关得掉
  assert.notEqual(h.scope().descendants().find((n) => hasClass(n, 'dspet-chat')), null, 'Escape 不该把对话面板一起关掉'); // 面板留着
});

test('意图识别：中间带句读的问句也算「要求记住」', () => {
  assert.equal(isRememberRequest('记住，以后要称我为“Master”'), true); // 截图里的原话：关键字后面紧跟逗号，旧正则匹配不到
  assert.equal(isRememberRequest('以后叫我「亲爱的用户」'), true); // 常见说法
  assert.equal(isRememberRequest('今天天气不错'), false); // 无关的话不打扰
  assert.equal(isRememberRequest('Remember my name is Tom'), true); // 英文
});

test('文案：用到的键必须都存在于内置字典，且宿主漏翻时不会露出键名', async () => {
  const used = new Set([...source.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1])); // 组件里直接用的键
  for (const m of source.matchAll(/translate\('([A-Za-z0-9_]+)'/g)) used.add(m[1]); // 宠物侧用的键
  for (const m of source.matchAll(/showBubble\('([A-Za-z0-9_]+)'/g)) used.add(m[1]); // 气泡用的键
  const zhBlock = source.slice(source.indexOf('      zh: {'), source.indexOf('\n      },\n    };', source.indexOf('      zh: {'))); // 内置中文字典
  const enBlock = source.slice(source.indexOf('      en: {'), source.indexOf('      zh: {')); // 内置英文字典
  const keysOf = (block) => new Set([...block.matchAll(/^        ([A-Za-z0-9_]+):/gm)].map((m) => m[1]));
  const zh = keysOf(zhBlock); // 中文键
  const en = keysOf(enBlock); // 英文键
  const missing = [...used].filter((key) => !zh.has(key) || !en.has(key)); // 任一侧缺失都不行
  assert.deepEqual(missing, [], `这些键没进字典：${missing.join(', ')}`); // 2.13.4 就是把 memMissed 漏了
  assert.ok(zh.has('memMissed'), 'memMissed 必须在内置字典里'); // 截图里的根因：加了调用却忘了加文案
  assert.ok(zh.has('memRecall'), 'memRecall 必须在内置字典里'); // 回顾气泡用的键
});

test('兜底提取：模型没写标记时，按原话把称呼记下来', () => {
  assert.equal(memoryFromUtterance('记住，以后要叫我“Master”').text, '称呼用户为「Master」'); // 截图里的原话
  assert.equal(memoryFromUtterance('以后要称我为「老板」').text, '称呼用户为「老板」'); // 称我为 X
  assert.equal(memoryFromUtterance('Call me Captain').key, 'salutation'); // 英文同样是统一键
  assert.equal(memoryFromUtterance('记住，以后说话简短点'), null); // 不是称呼就不乱猜，交给手动编辑
});

test('语义解析：只认 JSON，前后夹废话也能取出来', () => {
  assert.deepEqual(parseIntent('{"remember":true,"key":"salutation","text":"称呼用户为 Master"}'), { remember: true, key: 'salutation', text: '称呼用户为 Master' }); // 标准输出
  assert.deepEqual(parseIntent('好的：{"remember":true,"key":"tone","text":"语气轻松"} 完毕'), { remember: true, key: 'tone', text: '语气轻松' }); // 模型爱加废话
  assert.deepEqual(parseIntent('{"remember":false,"key":"","text":""}'), { remember: false }); // 明确判断没有偏好
  assert.equal(parseIntent('我觉得没有'), null); // 不是 JSON 就当解析失败
  assert.ok(buildIntentPrompt('以后叫我老板').includes('以后叫我老板')); // 提示词要带上原话
});

test('语义解析兜底：主回复没写标记，但语义解析认为有偏好 → 记忆 +1', async () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4' }, intentReply: '{"remember":true,"key":"salutation","text":"称呼用户为老板"}', replyText: '好嘞，以后就这么叫。' }); // 主回复故意不带标记
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 打开面板
  await h.render(); // 面板出现
  await new Promise((resolve) => setTimeout(resolve, 10)); // 等模型目录
  await h.render(); // 目录就绪
  h.byClass('dspet-chat-input')[0].listeners.change({ target: { value: '记住，以后要称呼我为老板' } }); // 一句「要求记住」
  await h.render(); // 输入框出现文字
  h.byClass('dspet-btn-primary')[0].listeners.click(); // 发送
  await new Promise((resolve) => setTimeout(resolve, 30)); // 等主回复与解析都走完
  const stored = JSON.parse(h.registry['dsh.deepseek-pet.chat.memory'] ?? '{"items":[]}'); // 落盘结果
  assert.equal(stored.items.length, 1, '语义解析给出的偏好应该被写进记忆'); // 核心断言
  assert.equal(stored.items[0].key, 'salutation'); // 键来自解析结果
  assert.ok(stored.items[0].text.includes('老板'), `正文应来自解析结果，实际 ${stored.items[0].text}`); // 语义兜底或句式兜底都算记下了老板这个称呼
});

test('语义解析判断没有偏好时，如实说没找到，不假装记住', async () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4' }, intentReply: '{"remember":false,"key":"","text":""}', replyText: '嗯。' }); // 解析器说没有偏好
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 打开面板
  await h.render(); // 面板出现
  await new Promise((resolve) => setTimeout(resolve, 10)); // 等模型目录
  await h.render(); // 目录就绪
  h.byClass('dspet-chat-input')[0].listeners.change({ target: { value: '记住，以后要早点休息' } }); // 一句不像偏好的话
  await h.render(); // 输入框出现文字
  h.byClass('dspet-btn-primary')[0].listeners.click(); // 发送
  await new Promise((resolve) => setTimeout(resolve, 30)); // 等异步走完
  const stored = JSON.parse(h.registry['dsh.deepseek-pet.chat.memory'] ?? '{"items":[]}'); // 落盘结果
  assert.equal(stored.items.length, 0, '不该凭空记住'); // 没有偏好就不写
  const pets = h.byClass('dspet-chat-msg-pet'); // 所有宠物消息（含问候）
  const lastText = textOf(pets[pets.length - 1]); // 最后一条宠物消息
  assert.ok(lastText.includes('memNothing') || lastText.includes('没找到能长期记住的偏好'), '应如实说明没找到：' + lastText); // 测试宿主没带字典时展示键名，两种形态都认
});

test('记忆写入后，标题栏条数当场更新（不用重开面板）', async () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4' }, intentReply: '{"remember":true,"key":"salutation","text":"称呼用户为老板"}', replyText: '好嘞。' }); // 解析器会给出一条偏好
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 打开面板
  await h.render(); // 面板出现
  await new Promise((resolve) => setTimeout(resolve, 10)); // 等模型目录
  await h.render(); // 目录就绪
  const label = () => textOf(h.byClass('dspet-chat-model-btn')[0]); // 记忆按钮上的文字
  assert.ok(label().includes('0'), `初始应是 0，实际 ${label()}`); // 初始状态
  h.byClass('dspet-chat-input')[0].listeners.change({ target: { value: '记住，以后叫我老板' } }); // 要求记住
  await h.render(); // 输入框出现文字
  h.byClass('dspet-btn-primary')[0].listeners.click(); // 发送
  await new Promise((resolve) => setTimeout(resolve, 30)); // 等回复与解析走完（期间父组件 setState 会触发重渲染）
  assert.ok(label().includes('1'), `写入后条数应当场变成 1，实际 ${label()}`); // 核心：不再需要重开面板
});

/** 打开对话面板并等模型目录就绪，后面的用例都从这一步开始。 */
async function openChat(h) {
  await h.render(); // 首屏
  h.root().descendants().find((n) => hasClass(n, 'dspet-handle')).listeners.doubleclick({ preventDefault() {} }); // 双击宠物
  await h.render(); // 面板出现
  await new Promise((resolve) => setTimeout(resolve, 10)); // 等模型目录
  await h.render(); // 目录就绪
}

/** 在面板里发一句话并等本轮收敛。 */
async function say(h, text) {
  h.byClass('dspet-chat-input')[0].listeners.change({ target: { value: text } }); // 填草稿
  await h.render(); // 输入框显示文字
  h.byClass('dspet-btn-primary')[0].listeners.click(); // 点发送
  await new Promise((resolve) => setTimeout(resolve, 30)); // 等主回复与可能的解析请求走完
}

test('渲染：记忆区随消息注入，普通消息不硬要求、要求记住时带硬指令', async () => {
  const items = [{ key: 'tone', text: '回答简短一点', updatedAt: NOW }]; // 一条已有偏好
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4', [MEMORY_KEY]: JSON.stringify({ items }) }, replyText: '收到。' }); // 预置记忆，主回复不带标记
  await openChat(h); // 打开面板
  await say(h, '你好'); // 普通消息
  const first = h.sent()[0]; // 第一条主请求
  assert.ok(first.startsWith('你好\n\n'), `记忆区应接在用户输入之后，实际开头：${first.slice(0, 20)}`); // 位置固定
  assert.ok(first.includes('【大肥鱼对用户偏好的记忆】')); // 记忆区标题
  assert.ok(first.includes('回答简短一点')); // 条目原文
  assert.ok(first.includes('标记格式')); // 写法规则每条都在
  assert.ok(!first.includes('本轮必须执行')); // 没要求记住时不硬逼她写标记
  await say(h, '记住，以后叫我老板'); // 要求记住
  const mains = h.sent().filter((text) => text.includes('【大肥鱼对用户偏好的记忆】')); // 主请求（解析请求不带记忆区）
  assert.equal(mains.length, 2); // 两句各一条
  assert.ok(mains[mains.length - 1].includes('本轮必须执行'), '被要求记住时主请求必须带硬指令'); // 核心回归点
});

test('记住开关关掉后：不注入、不发解析请求、不落库，标题栏提示已关', async () => {
  const items = [{ key: 'tone', text: '回答简短一点', updatedAt: NOW }]; // 原本记住的一条
  const h = createHarness({
    storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4', 'dsh.deepseek-pet.chat.remember': '0', [MEMORY_KEY]: JSON.stringify({ items }) }, // 开关存成 0
    replyText: '好。\n[memory:{"key":"salutation","text":"称呼用户为老板"}]', // 就算模型仍写标记也不该落库
    intentReply: '{"remember":true,"key":"salutation","text":"称呼用户为老板"}', // 解析器给了偏好也不该发
  });
  await openChat(h); // 打开面板
  assert.ok(textOf(h.root()).includes('[memOff]'), '关掉后标题栏应出现「记忆已关」小标'); // 界面状态与行为一致
  await say(h, '记住，以后叫我老板'); // an explicit remember request
  assert.equal(h.sent().length, 1, '关掉记忆后不应再发语义解析请求'); // 省掉一次模型调用
  assert.ok(!h.sent()[0].includes('【大肥鱼对用户偏好的记忆】'), '关掉记忆后不应再注入记忆区'); // 不把偏好发出去
  const stored = JSON.parse(h.registry[MEMORY_KEY]); // 落盘结果
  assert.deepEqual(stored.items.map((item) => item.text), ['回答简短一点']); // 已有条目保留且没被覆盖
});

test('回复只剩记忆标记时也要落库，并回一句记住啦', async () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4' }, replyText: '[memory:{"key":"salutation","text":"称呼用户为老板"}]', intentReply: '不是 JSON' }); // 主回复整句只有标记
  await openChat(h); // 打开面板
  await say(h, '记住，以后叫我老板'); // 要求记住
  const stored = JSON.parse(h.registry[MEMORY_KEY] ?? '{"items":[]}'); // 落盘结果
  assert.equal(stored.items.length, 1, '整句只剩标记时也必须落库'); // 2.14.0 这里会丢
  assert.ok(stored.items[0].text.includes('老板')); // 存的确实是这条偏好
  assert.equal(h.sent().length, 1, '主回复已经写了标记，不必再发解析请求'); // 串行兜底只在漏写时触发
  const pets = h.byClass('dspet-chat-msg-pet'); // 宠物消息
  assert.ok(textOf(pets[pets.length - 1]).includes('[memOnlyTag]'), '空正文应换成「记住啦」而不是空白'); // 用户能看到结果
  assert.ok(!textOf(h.root()).includes('[memory:'), '标记不能露在气泡里'); // 剥标记
});

test('两条不同中文键的偏好不会互相覆盖', () => {
  const first = extractMemory({ items: [] }, '好。\n[memory:{"key":"称呼","text":"称呼用户为老板"}]', NOW); // 第一条中文键
  const second = extractMemory(first.store, '好。\n[memory:{"key":"语气","text":"回答轻松一点"}]', NOW + 1); // 第二条中文键
  assert.equal(second.store.items.length, 2, '两条不同正文都应保留'); // 2.14.0 都会落到 note 互相覆盖
  assert.notEqual(second.store.items[0].key, second.store.items[1].key); // 键必须不同
});

test('清空对话会把记忆一起清掉', async () => {
  const items = [{ key: 'tone', text: '回答简短一点', updatedAt: NOW }]; // 先有一条记忆
  const h = createHarness({ storage: { [MEMORY_KEY]: JSON.stringify({ items }) } }); // 预置存储
  await openChat(h); // 打开面板
  assert.ok(textOf(h.byClass('dspet-chat-model-btn')[0]).includes('1'), '初始应显示 1 条'); // 前置条件
  h.byClass('dspet-chat-clear')[0].listeners.click(); // 第一次点：进入确认
  await h.render(); // 确认态
  h.byClass('dspet-chat-clear')[0].listeners.click(); // 第二次点：真正清空
  await h.render(); // 清空后
  assert.equal(h.registry[MEMORY_KEY] !== undefined ? JSON.parse(h.registry[MEMORY_KEY]).items.length : 0, 0, '清空对话必须连记忆一起清掉'); // 存储归零
  assert.ok(textOf(h.byClass('dspet-chat-model-btn')[0]).includes('0'), '标题栏条数应同步归零'); // 界面同步
});

test('本地存储损坏时按空记忆处理，聊天照常', async () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.chat.model': 'deepseek-account::deepseek-v4', [MEMORY_KEY]: '{坏掉的 JSON' } }); // 存储里是坏数据
  await openChat(h); // 打开面板
  assert.ok(textOf(h.byClass('dspet-chat-model-btn')[0]).includes('0'), '坏数据应当当空处理'); // 不炸
  await say(h, '你好'); // 照常发送
  assert.ok(h.sent()[0].includes('还没有记住任何偏好'), '空记忆也要带上规则，否则她永远学不会记'); // 2.13.0 的根因
});
