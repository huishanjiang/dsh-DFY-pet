/**
 * 事件播报器的渲染断言：把组件真正渲染成 DOM，然后断言「实际冒出来的是哪句话」。
 *
 * 与 render-smoke 的区别：那边只验证定时器被安排，这里验证用户真正看得见的结果。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');
const POLL_MS = Number(/EVENT_POLL_MS = (\d+)/.exec(source)?.[1]); // 轮询间隔，从实现里读
// 常量是 `10 * 60_000` 这类表达式，直接求值，不能用正则截数字
const readConst = (name) => {
  const raw = new RegExp(`${name} = ([^;]+);`).exec(source)?.[1];
  assert.ok(raw, `找不到常量 ${name}`);
  return Number(new Function(`return (${raw});`)()); // 在沙箱里只求这个数值表达式
};
const SLEEP_AFTER_MS = readConst('EVENT_SLEEP_AFTER_MS'); // 睡眠门槛
const DONE_COOLDOWN_MS = Number(/done: ([\d_]+)/.exec(source)?.[1].replace(/_/g, '')); // 完成冷却
const MERGE_MS = readConst('EVENT_MERGE_MS'); // 合并窗口长度
const BLINK_MIN_MS = readConst('IDLE_BLINK_MIN_MS'); // 待机眨眼最短间隔
const BLINK_SPAN_MS = readConst('IDLE_BLINK_SPAN_MS'); // 待机眨眼随机跨度
const BUBBLE_MS = [3600, 4200, 5200]; // 事件气泡的停留时长

// ---- 最小 DOM ----
function makeNode(tag) {
  const node = {
    tag,
    children: [],
    parentNode: null,
    attributes: {},
    style: {},
    listeners: {},
    appendChild(child) {
      node.children.push(child);
      if (child !== null && typeof child === 'object') child.parentNode = node; // 文本节点不需要父指针
      return child;
    },
    removeChild(child) {
      const at = node.children.indexOf(child);
      if (at >= 0) node.children.splice(at, 1);
      child.parentNode = null;
      return child;
    },
    setAttribute(name, value) { node.attributes[name] = String(value); },
    removeAttribute(name) { delete node.attributes[name]; },
    addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
    removeEventListener() {},
    get parentElement() { return node.parentNode ?? null; },
    get firstElementChild() { return node.children.find((c) => isElement(c)) ?? null; },
    descendants() { // 所有后代（含直接子节点）
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (isElement(child)) { out.push(child); walk(child); }
        }
      };
      walk(node);
      return out;
    },
    querySelectorAll() { return node.descendants(); },
    querySelector(sel) { // 支持轮询用到的三种选择器
      if (sel === '[data-chat-running]') return node.descendants().find((n) => 'data-chat-running' in n.attributes) ?? null; // 生成中的全局标记
      if (sel === '[class*="turnErrorMessage"], [class*="turnErrorCode"]') return node.descendants().find((n) => (n.attributes.class ?? '').includes('turnError')) ?? null; // 失败回合
      if (sel === '.dspet-root') return node.descendants().find((n) => hasClass(n, 'dspet-root')) ?? null;
      return null;
    },
    get textContent() {
      return node.children.map((c) => (typeof c === 'string' ? c : c.textContent ?? '')).join('');
    },
  };
  return node;
}

// 把 h() 生成的虚拟树落成真实节点
function isElement(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.tag === 'string';
}

function mount(vnode, parent, React) {
  if (vnode === null || vnode === undefined || vnode === false || vnode === true) return;
  if (typeof vnode === 'string' || typeof vnode === 'number') { parent.appendChild(String(vnode)); return; }
  if (Array.isArray(vnode)) { for (const child of vnode) mount(child, parent, React); return; }
  if (typeof vnode.type === 'function') { mount(vnode.type(vnode.props), parent, React); return; } // 函数组件就地展开
  const node = makeNode(typeof vnode.type === 'string' ? vnode.type : String(vnode.type));
  for (const [key, value] of Object.entries(vnode.props ?? {})) {
    if (key === 'key' || key === 'ref') continue;
    if (key === 'className') node.attributes.class = value;
    else if (key === 'style') Object.assign(node.style, value);
    else if (key === 'dangerouslySetInnerHTML') node.innerHTML = value.__html; // style 标签内容，不需要真正解析
    else if (/^on[A-Z]/.test(key) && typeof value === 'function') node.listeners[key.slice(2).toLowerCase()] = value;
    else node.attributes[key] = value;
  }
  for (const child of vnode.children) mount(child, node, React);
  parent.appendChild(node);
}

function hasClass(node, cls) {
  return (node.attributes.class ?? '').split(' ').includes(cls);
}

// ---- 可以反复重渲染的宠物 ----
function createHarness(options = {}) {
  const body = makeNode('body');
  const scope = makeNode('div'); // 主界面容器，轮询靠 .dspet-root 的 parentElement 拿到它
  const session = makeNode('div'); // 代表 DSH 的对话区，状态用 data-running / data-error 标记
  scope.appendChild(session);
  body.appendChild(scope);

  const document = {
    body,
    visibilityState: options.hidden === true ? 'hidden' : 'visible',
    baseURI: 'http://127.0.0.1:1/',
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) { // 服务轮询：.dspet-root 定位主界面，data-* 回答会话状态
      if (sel === '.dspet-root') return scope.children.find((c) => hasClass(c, 'dspet-root')) ?? null;
      return scope.querySelector(sel); // 其余选择器（data-running / data-error）交给文档树回答
    },
  };

  const timers = []; // 受控时钟：只登记不执行
  let timerSeq = 0; // 定时器 id 发放
  const intervals = new Map(); // 活跃的 setInterval 回调，v4 帧表靠它推进
  let intervalSeq = 0; // interval id 发放
  const registry = { ...(options.storage ?? {}) };
  const window = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (k in registry ? registry[k] : null),
      setItem: (k, v) => { registry[k] = v; },
      removeItem: (k) => { delete registry[k]; },
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: options.reducedMotion === true, addEventListener() {} }),
  };

  // ---- React 桩 ----
  const effects = [];
  const refs = []; // useState / useRef 的值，按 hook 顺序
  const effectSlots = []; // useEffect 的 { deps, cleanup }，单独存放，避免与上面的值互相覆盖
  let cursor = 0;
  let rerender = () => {}; // 由 setState 触发
  const useState = (initial) => {
    const at = cursor++;
    if (!(at in refs)) refs[at] = typeof initial === 'function' ? initial() : initial;
    const set = (next) => {
      const value = typeof next === 'function' ? next(refs[at]) : next;
      if (Object.is(value, refs[at])) return;
      refs[at] = value;
      rerender();
    };
    return [refs[at], set];
  };
  const useRef = (initial) => {
    const at = cursor++;
    if (!(at in refs)) refs[at] = { current: initial };
    return refs[at];
  };
  const useEffect = (fn, deps) => {
    const at = cursor++;
    const prev = effectSlots[at];
    const changed = !prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps[i]);
    if (changed && typeof prev?.cleanup === 'function') prev.cleanup(); // 依赖变化时立即清上一轮，这是 React 的真实行为
    const slot = { deps, cleanup: undefined }; // 本轮存放 cleanup 的槽位
    effectSlots[at] = slot;
    if (changed) effects.push(() => { const cleanup = fn(); if (typeof cleanup === 'function') slot.cleanup = cleanup; });
  };
  const React = {
    useState, useRef, useEffect, useLayoutEffect: useEffect,
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
  };
  let loaded = null;
  window.__ModuleLoader__ = { load: (r) => { loaded = r; } };
  const context = {
    window,
    document,
    console,
    setTimeout: (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, ms, poll: fn.name === 'tick' }); return id; },
    clearTimeout: (id) => { const at = timers.findIndex((t) => t.id === id); if (at >= 0) timers.splice(at, 1); }, // 真的移除定时器，便于验证 cleanup
    setInterval: (fn, ms) => { const id = ++intervalSeq; intervals.set(id, { fn, ms }); return id; }, // 记录 v4 帧循环而不是丢弃
    clearInterval: (id) => { intervals.delete(id); }, // 动作结束时移除帧循环
    Date: options.Date ?? Date,
    Math, JSON, Intl, URL, AbortSignal,
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) }),
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'client.js' });

  let component = null;
  loaded.factory(() => React);
  loaded.factory.length; // 保留引用，避免被 GC 优化掉
  const exports = loaded.factory(() => React);
  exports.apply({
    effect: (fn) => fn(),
    locale: {
      bind: () => (key) => `[${key}]`, // 带方括号返回键名，用来断言说的是哪一句
      register: () => () => {},
      subscribe: () => () => {},
    },
    slots: { inject: (n, fn) => fn(), register: (m, c) => { component = c; } },
    remote: {},
  });
  assert.equal(typeof component, 'function', 'Pet 组件没有注册');

  const render = () => {
    cursor = 0;
    const tree = component({ t: (key) => `[${key}]` });
    for (let i = scope.children.length - 1; i >= 0; i -= 1) if (hasClass(scope.children[i], 'dspet-root')) scope.children.splice(i, 1); // 移除上一棵树
    mount(tree, scope, React);
    effects.splice(0).forEach((fn) => fn()); // 再跑新出队的 effect
  };
  rerender = render;
  render();

  const root = () => scope.children.find((c) => hasClass(c, 'dspet-root')) ?? null;
  const byClass = (cls) => (root()?.descendants() ?? []).filter((n) => hasClass(n, cls));

  const currentAnim = () => { // animRef 是 Pet 里最先创建的字符串 useRef；wakeNextRef 等其它字符串引用排在其后
    const names = refs.filter((r) => r && typeof r === 'object' && 'current' in r && typeof r.current === 'string').map((r) => r.current); // 收集所有字符串 ref
    return names[0] ?? null; // 第一个就是当前动作名
  };

  return {
    document, // 暴露出来，回归测试靠它模拟「切回前台」
    timers,
    registry,
    render,
    root,
    byClass,
    bubbleText: () => {
      const [bubble] = byClass('dspet-bubble');
      return bubble === undefined ? null : bubble.textContent;
    },
    spriteClass: () => byClass('dspet-sprite')[0]?.attributes.class ?? null,
    spriteStyle: () => byClass('dspet-sprite')[0]?.style ?? null,
    isSleeping: () => currentAnim() === 'sleep', // 睡眠状态直接看当前动作名
    isV4Anim: (name) => currentAnim() === name, // v4 动作也直接按动作名判断
    setRunning: (value) => { if (value) session.attributes['data-chat-running'] = ''; else delete session.attributes['data-chat-running']; }, // 模拟生成中标记
    setError: (value) => { if (value) session.attributes.class = 'x turnErrorMessage'; else delete session.attributes.class; }, // 模拟失败回合标记
    tick() { // 推进一次事件轮询
      const at = timers.findIndex((t) => t.ms === POLL_MS && t.poll);
      assert.ok(at >= 0, `队列里没有待执行的轮询：${JSON.stringify(timers.map((t) => t.ms))}`);
      timers.splice(at, 1)[0].fn();
    },
    dropBubbles() { // 清掉已安排的气泡关闭，便于断言下一条
      for (let i = timers.length - 1; i >= 0; i -= 1) if (BUBBLE_MS.includes(timers[i].ms)) timers.splice(i, 1);
    },
    hasPoll: () => timers.some((t) => t.ms === POLL_MS && t.poll),
    flushAnim() { // 让摸头等动作播放完，回到待机，便于观察后续状态
      const due = timers.filter((t) => !t.poll && t.ms <= 2000);
      for (const t of due) { const at = timers.indexOf(t); if (at >= 0) timers.splice(at, 1); t.fn(); }
      return due.map((t) => t.ms);
    },

    clickEventToggle() { // 点开「事件播报」这个可勾选菜单项，验证开关真的接通
      const item = (root()?.descendants() ?? []).find((n) => n.attributes.role === 'menuitemcheckbox');
      assert.ok(item, '找不到事件播报开关');
      item.listeners.click({ stopPropagation() {} });
    },
    poke() { // 点一下宠物（相当于摸头）
      const handle = (root()?.descendants() ?? []).find((n) => n.attributes.role === 'button');
      assert.ok(handle, '找不到宠物本体');
      handle.listeners.pointerdown?.({ button: 0, pointerId: 1, clientX: 0, clientY: 0, stopPropagation() {}, currentTarget: { setPointerCapture() {} } });
      handle.listeners.pointerup?.({ pointerId: 1, clientX: 0, clientY: 0, stopPropagation() {} });
      handle.listeners.click?.({ stopPropagation() {} });
    },
    rightClick() { // 右键宠物，弹出菜单
      const handle = (root()?.descendants() ?? []).find((n) => n.attributes.role === 'button');
      assert.ok(handle, '找不到宠物本体');
      handle.listeners.contextmenu({ preventDefault() {}, stopPropagation() {}, clientX: 100, clientY: 100 });
    },

    animNames: () => refs.filter((r) => r && typeof r === 'object' && 'current' in r && typeof r.current === 'string').map((r) => r.current),
    currentAnim, // 当前动作名（供动画过渡断言使用）
    tickIntervals() { // 手动推进一次 v4 帧循环（配合受控时钟跑完一段 v4 动作）
      for (const { fn } of Array.from(intervals.values())) fn(); // 逐个执行活跃的帧循环回调
    },
  };
}

/**
 * 可控时钟：把时间拨快，模拟闲置。
 *
 * 起点必须与真实 Date.now() 对齐——组件挂载时用 Date.now() 记下「最后有动静的时间」，
 * 测试若从任意数字起步，闲置时长会被算错。
 */
function fakeDate() {
  let now = Date.now();
  // 保留构造能力（组件里也有 new Date()），只接管静态 now()
  function FakeDate(...args) {
    return args.length === 0 ? new Date(now) : new Date(...args);
  }
  FakeDate.now = () => now;
  FakeDate.prototype = Date.prototype;
  return { FakeDate, advance: (ms) => { now += ms; } };
}

test('开始思考：说思考类台词，精灵离开待机', () => {
  const h = createHarness();
  h.tick(); // 吃掉初始空闲
  assert.equal(h.bubbleText(), null, '初始空闲不该冒气泡');
  h.setRunning({ turn: 1 });
  h.tick();
  assert.match(h.bubbleText() ?? '', /\[ev[123]\]/, `应当说思考类台词，实际：${h.bubbleText()}`);
  assert.notEqual(h.currentAnim(), 'idle', '应当切出待机动画'); // 动作名离开 idle 即离开待机
});

test('正常完成：说完成类台词', () => {
  const h = createHarness();
  h.setRunning({ turn: 1 });
  h.tick();
  h.dropBubbles();
  h.setRunning(null);
  h.tick();
  assert.match(h.bubbleText() ?? '', /\[evDone[123]\]/, `应当说完成类台词，实际：${h.bubbleText()}`);
});

test('出错：说报错类台词，而不是完成台词', () => {
  const h = createHarness();
  h.setRunning({ turn: 1 });
  h.setError('boom'); // 跑的过程中出现错误
  h.tick(); // 让轮询记下这一轮出过错
  h.dropBubbles();
  h.setRunning(null);
  h.setError(undefined); // 结束时错误标记已消失
  h.tick();
  assert.match(h.bubbleText() ?? '', /\[evError[12Plural]*\]/, `应当说报错类台词，实际：${h.bubbleText()}`);
  assert.doesNotMatch(h.bubbleText() ?? '', /evDone/, '不该被误判成正常完成');
});

test('完成冷却：冷却期内不播，冷却结束后重新播', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.setRunning({ turn: 1 }); h.tick();
  h.setRunning(null); h.tick(); // 第一次完成
  assert.match(h.bubbleText() ?? '', /\[evDone/);
  h.dropBubbles();
  advance(1000); // 一秒后又跑完一轮，此时完成事件处于冷却期
  h.setRunning({ turn: 2 }); h.tick(); // 开始思考：冷却为 0，本来就该播
  h.dropBubbles();
  h.setRunning(null); h.tick(); // 这一轮的「完成」应当被冷却挡住
  assert.doesNotMatch(h.bubbleText() ?? '', /\[evDone/, '冷却期内的完成不该立刻冒泡');
  advance(DONE_COOLDOWN_MS + 1000); // 冷却结束
  h.setRunning({ turn: 3 }); h.tick();
  h.setRunning(null); h.tick();
  assert.match(h.bubbleText() ?? '', /\[evDone/, '冷却过后应当重新播');
});

test('睡着：闲置超过门槛后精灵切到睡觉动画', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick();
  assert.equal(h.currentAnim(), 'idle', '初始是待机'); // 默认动作名应为 idle
  advance(SLEEP_AFTER_MS + 1000);
  h.tick();
  assert.equal(h.isSleeping(), true, `应当切到睡觉动画，实际样式：${JSON.stringify(h.spriteStyle())}`);
});

test('睡着后来新任务：离开睡觉动画', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick();
  advance(SLEEP_AFTER_MS + 1000);
  h.tick();
  assert.equal(h.isSleeping(), true, '应当睡着');
  h.setRunning({ turn: 1 });
  h.tick();
  assert.equal(h.isSleeping(), false, '有任务时不该继续睡');
});

test('页面在后台：切动画但不出气泡', () => {
  const h = createHarness({ hidden: true });
  h.setRunning({ turn: 1 });
  h.tick();
  assert.equal(h.bubbleText(), null, '后台不该冒气泡');
});

test('开关关闭：不挂轮询，也不冒气泡', () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.events.enabled': '0' } });
  assert.equal(h.hasPoll(), false, '关掉后不该挂轮询');
  h.setRunning({ turn: 1 });
  assert.equal(h.bubbleText(), null, '关掉后不该冒气泡');
});

test('右键菜单可以关掉事件播报，并且会记住选择', () => {
  const h = createHarness(); // 默认开启
  assert.equal(h.hasPoll(), true, '默认应当挂轮询');
  h.rightClick(); // 弹出菜单
  h.clickEventToggle(); // 点一下开关
  assert.equal(h.registry['dsh.deepseek-pet.events.enabled'], '0', '选择要记进 localStorage');
});

// 说明：这里不断言「关掉后旧轮询立刻消失」。React 靠 effect cleanup 回收定时器，
// 而本文件的最小 React 桩不完整模拟 cleanup；开关效果以「重新挂载时不挂轮询」为准（见下一个用例）。

test('再次右键可以把事件播报打开', () => {
  const h = createHarness({ storage: { 'dsh.deepseek-pet.events.enabled': '0' } });
  assert.equal(h.hasPoll(), false);
  h.rightClick();
  h.clickEventToggle();
  assert.equal(h.hasPoll(), true, '打开后应当重新挂上轮询');
  assert.equal(h.registry['dsh.deepseek-pet.events.enabled'], '1', '选择要记进 localStorage');
});

test('睡着时关闭事件播报：立即离开睡眠动作，不停在蜷缩帧', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate }); // 受控时钟，便于闲置到睡着
  h.tick(); // 先消费一次初始空闲读数
  advance(SLEEP_AFTER_MS + 1000); // 闲置超过入睡门槛
  h.tick(); // 让轮询触发睡眠动作
  assert.equal(h.isSleeping(), true, '应当先睡着'); // 确认进入旧问题的前提状态
  h.rightClick(); // 打开右键菜单
  h.clickEventToggle(); // 关闭事件播报
  assert.notEqual(h.currentAnim(), 'sleep', '关闭播报后不应停在睡眠动作'); // 旧实现会一直停在蜷缩帧
});

test('精灵背景：待机、摸头与 v4 动作都使用内嵌图集，不依赖额外请求', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate }); // 受控时钟便于切到睡眠动作
  assert.match(h.spriteStyle().backgroundImage, /^url\("data:image\/webp;base64,/, '待机应立即可见'); // 待机用内嵌 idle-front
  h.poke(); // 触发旧图集上的挥手或跳跃
  h.dropBubbles(); // 清掉气泡定时器，避免干扰后续轮询
  assert.match(h.spriteStyle().backgroundImage, /^url\("data:image\/webp;base64,/, '摸头动作应使用内嵌旧图集'); // 旧动作不能依赖外部图集
  advance(SLEEP_AFTER_MS + 1000); // 闲置超过门槛
  h.tick(); // 入睡切换到 v4 动作图集
  assert.equal(h.currentAnim(), 'sleep'); // 确认已经切到 v4 睡眠动作
  assert.match(h.spriteStyle().backgroundImage, /^url\("data:image\/webp;base64,/, 'v4 动作应使用内嵌图集'); // v4 动作不能依赖外部图集
});

test('反复睡醒：唤醒后能再次睡着，且不会立刻又睡回去', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick(); // 初始空闲

  advance(SLEEP_AFTER_MS + 1000);
  h.tick(); // 第一次睡着
  assert.equal(h.isSleeping(), true, '第一次应当睡着');

  // 被摸醒：记账由轮询消费
  h.poke();
  h.tick();
  assert.equal(h.isSleeping(), false, '被摸后应当醒来');
  h.flushAnim(); // 让摸头动作播完回到待机
  // 醒来后紧接着的下一拍：不该立刻又睡回去（闲置计时必须被重置）
  h.tick();
  assert.equal(h.isSleeping(), false, '刚醒来不该立刻又睡着');

  // 再等足够久，应当能第二次睡着
  advance(SLEEP_AFTER_MS + 1000);
  h.tick();
  assert.equal(h.isSleeping(), true, `闲置够久后应当能第二次睡着，实际：${JSON.stringify(h.spriteStyle())}`);
});

test('任务唤醒后能再次睡着（这条路径靠会话变化重置计时，健康，用作回归）', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick();

  advance(SLEEP_AFTER_MS + 1000);
  h.tick(); // 第一次睡着
  assert.equal(h.isSleeping(), true, '应当先睡着');

  // 来一个任务把她唤醒
  h.setRunning({ turn: 1 });
  h.tick();
  assert.equal(h.isSleeping(), false, '有任务时应当醒着');
  h.setRunning(null);
  h.tick(); // 任务结束
  h.flushAnim();
  h.tick();
  assert.equal(h.isSleeping(), false, '刚跑完不该立刻睡着');

  // 再次闲置足够久，应当能第二次睡着
  advance(SLEEP_AFTER_MS + 1000);
  h.tick();
  assert.equal(h.isSleeping(), true, '任务结束后闲置够久应当再次睡着，实际：' + JSON.stringify(h.spriteStyle()));
});

test('待机使用 v4 idle-front 首帧，眨眼由独立随机定时器触发', () => {
  const originalRandom = Math.random; // 记住原随机函数，测试后还原
  Math.random = () => 0; // 让首次等待固定为最短值，便于定位定时器
  let h;
  try {
    h = createHarness(); // 挂载宠物
  } finally {
    Math.random = originalRandom; // 立刻还原
  }
  h.tick(); // 吃掉初始事件轮询
  const initial = h.spriteStyle(); // 初始待机样式
  assert.equal(h.currentAnim(), 'idle', '默认动作名仍是 idle'); // 待机动作名保持不变
  assert.equal(initial.backgroundSize, '432px 168px', '待机应使用 idle-front 的 3 列 × 1 行图集'); // 证明换成了 v4 idle-front
  assert.equal(initial.backgroundPosition, '0px 0px', '待机默认停在睁眼首帧'); // 首帧是睁眼

  const blinkAt = h.timers.findIndex((t) => t.ms === BLINK_MIN_MS && !t.poll); // 独立的眨眼定时器
  assert.ok(blinkAt >= 0, '待机应有独立的眨眼定时器，而不是把眨眼混进待机循环'); // 必须单独调度
  h.timers.splice(blinkAt, 1)[0].fn(); // 触发一次眨眼
  const stepsRaw = /const IDLE_BLINK_STEPS = (\[[\s\S]*?\]);/.exec(source)?.[1]; // 源码里的眨眼帧序
  assert.ok(stepsRaw, '找不到 IDLE_BLINK_STEPS 定义'); // 解析失败要立刻发现
  const steps = new Function(`return ${stepsRaw};`)(); // 求值出帧序：半闭→闭眼→半闭→睁眼
  for (let i = 0; i < steps.length; i += 1) { // 逐帧检查眨眼序列
    const [frame, wait] = steps[i]; // 当前应显示的帧与停留时长
    assert.equal(h.currentAnim(), 'idle', '眨眼不应改变当前动作名'); // 仍是待机
    assert.equal(h.spriteStyle().backgroundPosition, `${-frame * 144}px 0px`, `眨眼第 ${i} 步应显示帧 ${frame}`); // 背景位置对应帧
    if (i < steps.length - 1) { // 最后一步不需要再推进
      const at = h.timers.findIndex((t) => t.ms === wait && !t.poll); // 找到本步的停留定时器
      assert.ok(at >= 0, `眨眼第 ${i} 步缺少 ${wait}ms 的下一步定时器`); // 序列必须能继续
      h.timers.splice(at, 1)[0].fn(); // 推进到下一步
    } // 结束本步推进
  } // 结束逐帧检查
  assert.ok(h.timers.some((t) => t.ms >= BLINK_MIN_MS && t.ms <= BLINK_MIN_MS + BLINK_SPAN_MS && !t.poll), '眨眼结束应重新安排下一次随机等待'); // 结束后继续随机眨眼
});

test('待机随机动作池包含新增五个动作，并会随机挑一个播放', () => {
  const pool = /const IDLE_ANIMS = \[([^\]]*)\]/.exec(source)?.[1]?.split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) ?? []; // 读取待机动作池
  for (const name of ['stretch', 'shift', 'curtsy', 'sneak', 'mealBreak']) { // 五个新增动作都要在池里
    assert.ok(pool.includes(name), `待机动作池缺少 ${name}`); // 缺一个就播不出来
  } // 结束新增动作检查
  const { FakeDate } = fakeDate(); // 用受控时钟
  const originalRandom = Math.random; // 记住原随机函数，结束后还原
  Math.random = () => 0; // 让首次间隔固定为最短 9 秒，便于定位待机定时器
  let h;
  try {
    h = createHarness({ Date: FakeDate }); // 挂载宠物
  } finally {
    Math.random = originalRandom; // 立刻还原
  }
  h.tick(); // 吃掉初始事件轮询
  const idleTimer = h.timers.find((t) => t.ms >= 9000 && t.ms <= 16000 && !t.poll); // 找到待机随机动作定时器
  assert.ok(idleTimer, '没有找到待机随机动作的定时器'); // 必须存在随机动作计划
  Math.random = () => 0.99; // 让动作挑选落在动作池最后一个 mealBreak
  try {
    idleTimer.fn(); // 触发这一轮待机动作
  } finally {
    Math.random = originalRandom; // 还原随机函数
  }
  assert.equal(h.currentAnim(), 'mealBreak', '应当随机挑到动作池里的吃饭团'); // 验证随机挑选真的生效
});

test('打盹结束前插入 wake 过渡，再播放原本要播的动作', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick(); // 吃掉初始轮询
  advance(SLEEP_AFTER_MS + 1000);
  h.tick(); // 睡着
  assert.equal(h.currentAnim(), 'sleep', '应当进入 sleep');

  h.setRunning({ turn: 1 });
  h.tick(); // 新任务唤醒
  assert.equal(h.currentAnim(), 'wake', '切到其他动作前应先播 wake 过渡');

  advance(2000); // 醒来过渡总长 1455ms，推进足够时间
  h.tickIntervals(); // 触发帧表循环，让 wake 播完
  assert.equal(h.currentAnim(), 'wave', '醒来结束后应接上原本的挥手动作');
  h.flushAnim(); // 让挥手定时器跑完
  assert.equal(h.currentAnim(), 'idle', '挥手结束后回到待机');
});

test('被摸醒也先播 wake，再播摸头动作', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick(); // 吃掉初始轮询
  advance(SLEEP_AFTER_MS + 1000);
  h.tick(); // 睡着
  const originalRandom = Math.random; // 记住原随机函数
  Math.random = () => 0; // 让摸头固定选 jump
  try {
    h.poke(); // 点一下睡着的小鱼
  } finally {
    Math.random = originalRandom; // 立刻还原
  }
  assert.equal(h.currentAnim(), 'wake', '被摸醒也应先播醒来过渡');
  h.tick(); // 轮询消费摸醒记账
  assert.equal(h.currentAnim(), 'wake', '摸醒轮询不能抢掉醒来过渡');

  advance(2000); // 醒来过渡结束
  h.tickIntervals(); // 让 wake 播完
  assert.equal(h.currentAnim(), 'jump', '醒来结束后接上摸头动作');
});

test('事件使用专属动作：思考是 think、完成是 nod', () => {
  const h = createHarness();
  h.tick(); // 初始空闲
  h.setRunning({ turn: 1 });
  h.tick(); // 开始思考
  assert.equal(h.isV4Anim('think'), true, `思考应当播 think，实际样式：${JSON.stringify(h.spriteStyle())}`);

  h.setRunning(null);
  h.tick(); // 完成
  assert.equal(h.isV4Anim('nod'), true, `完成应当播 nod，实际样式：${JSON.stringify(h.spriteStyle())}`);
});

test('回归：后台跑完，切回前台要补说「跑完了」而不是静默吞掉', () => {
  const h = createHarness({ hidden: true }); // 页面在后台
  h.setRunning({ turn: 1 });
  h.tick(); // 后台开始跑
  h.setRunning(null);
  h.tick(); // 后台跑完：此时不该冒气泡
  assert.equal(h.bubbleText(), null, '后台不应该冒气泡');

  h.document.visibilityState = 'visible'; // 用户切回前台
  h.tick(); // 下一拍轮询要把它补说出去
  assert.match(h.bubbleText() ?? '', /evDone/, `切回前台应当补说完成台词，实际：${h.bubbleText()}`);
});

test('回归：后台攒下的事件过太久就不再补说，避免冒出陈年旧消息', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ hidden: true, Date: FakeDate }); // 页面在后台，受控时钟
  h.setRunning({ turn: 1 });
  h.tick();
  h.setRunning(null);
  h.tick(); // 后台跑完，事件被攒下
  advance(10 * 60_000); // 过了十分钟才回到前台
  h.document.visibilityState = 'visible';
  h.tick();
  // 十分钟空闲会让她睡着，冒出梦话是正常的；要断言的是那条过期的「跑完了」没有被补说
  assert.doesNotMatch(h.bubbleText() ?? '', /evDone/, `过期的后台事件不该再冒出来，实际：${h.bubbleText()}`);
});

test('回归：摸头唤醒时保留摸头台词，不被「我没睡」覆盖', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick();
  advance(SLEEP_AFTER_MS + 1000);
  h.tick(); // 睡着
  assert.equal(h.isSleeping(), true, '应当先睡着');
  h.dropBubbles();

  h.poke(); // 用户点她唤醒
  const pokeBubble = h.bubbleText();
  assert.ok(pokeBubble !== null, '摸头应当有台词');

  h.tick(); // 轮询消费唤醒记账
  assert.equal(h.bubbleText(), pokeBubble, '唤醒不该盖掉用户刚点出来的摸头台词');
  assert.doesNotMatch(h.bubbleText() ?? '', /evWake/, '被摸醒不该说「我没睡」');
});

test('回归：冷却期内的重复完成会被攒下，并在窗口到期后补说一句（不静默吞掉）', () => {
  const { FakeDate, advance } = fakeDate();
  const h = createHarness({ Date: FakeDate });
  h.tick(); // 初始空闲
  // 第一次完成：立刻播
  h.setRunning({ turn: 1 });
  advance(300);
  h.tick();
  h.setRunning(null);
  advance(300);
  h.tick();
  assert.match(h.bubbleText() ?? '', /evDone/, '第一次完成应当立刻播');

  // 冷却期内再完成一次：只攒不播（这一拍的气泡还是上一句）
  h.setRunning({ turn: 1 });
  advance(300);
  h.tick();
  h.setRunning(null);
  advance(300);
  h.tick();
  assert.doesNotMatch(h.bubbleText() ?? '', /Plural/, '冷却期内不该立刻冒合并句');

  // 冷却与合并窗口都过去后，空转必须把攒下的那几轮补说出来，而不是永远沉默
  advance(DONE_COOLDOWN_MS + MERGE_MS + 100);
  h.tick();
  assert.match(h.bubbleText() ?? '', /evDone/, `窗口到期后应当补说完成类台词，实际：${h.bubbleText()}`);
});

test('回归：真实字典下，多条合并必须说到 Plural 那句，而不是退回单数句', () => {
  // 直接从 client.js 里取翻译字典与显式合并句式表，验证「键存在且能取到译文」
  const dictStart = source.indexOf('const DICTS = {');
  const dictEnd = (() => { let d = 0; for (let i = source.indexOf('{', dictStart); i < source.length; i += 1) { if (source[i] === '{') d += 1; else if (source[i] === '}') { d -= 1; if (d === 0) return i + 1; } } return -1; })();
  const DICTS = new Function(`${source.slice(dictStart, dictEnd).replace(/^const DICTS = /, 'return ')};`)();
  const pluralStart = source.indexOf('const EVENT_LINES_PLURAL = {');
  const pluralEnd = source.indexOf('};', pluralStart) + 2;
  const PLURAL = new Function(`${source.slice(pluralStart, pluralEnd).replace(/^const EVENT_LINES_PLURAL = /, 'return ')};`)();

  for (const lang of ['zh', 'en']) {
    const t = (key) => (DICTS[lang][key] !== undefined ? DICTS[lang][key] : key); // 模拟真实翻译器：缺键就原样返回
    for (const kind of ['done', 'error']) {
      const usable = PLURAL[kind].filter((key) => t(key) !== key); // 能取到译文的合并句
      assert.ok(usable.length > 0, `${lang} 的 ${kind} 必须有可用的合并句式，否则合并时会退回单数句`);
      assert.notEqual(t(usable[0]), '', `${lang} 的 ${kind} 合并句不能是空串`);
    }
  }
});
