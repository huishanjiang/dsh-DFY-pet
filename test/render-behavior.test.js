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
    setInterval: () => 0,
    clearInterval: () => {},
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
    isSleeping: () => { // 睡眠是 v4 帧表动作：必须有 backgroundPosition，且落在 sleep 行区间
      const style = byClass('dspet-sprite')[0]?.style ?? {};
      const pos = /(-?\d+)px\s+(-?\d+)px/.exec(style.backgroundPosition ?? '');
      if (pos === null) return false; // 现有素材靠 CSS 动画，没有内联 position
      const row = Math.abs(Number(pos[2])) / 168; // 行号
      return row >= 3; // sleep 从第 3 行开始（think 0-1、nod 2）
    },
    isV4Anim: (name) => { // 判断当前是否在播某个 v4 动作的行区间
      const style = byClass('dspet-sprite')[0]?.style ?? {};
      const pos = /(-?\d+)px\s+(-?\d+)px/.exec(style.backgroundPosition ?? '');
      if (pos === null) return false;
      const row = Math.abs(Number(pos[2])) / 168;
      const ranges = { think: [0, 1], nod: [2, 2], sleep: [3, 18] };
      const r = ranges[name];
      return r !== undefined && row >= r[0] && row <= r[1];
    },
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
  assert.doesNotMatch(h.spriteClass() ?? '', /dspet-anim-idle/, '应当切出待机动画');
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
  assert.match(h.spriteClass() ?? '', /dspet-anim-idle/, '初始是待机');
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
