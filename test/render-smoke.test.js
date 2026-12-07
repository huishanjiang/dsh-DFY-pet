/**
 * 事件播报器的挂载验证：在 Node 里搭最小 DOM 与 React 桩，把整个客户端 bundle 跑起来，
 * 然后改写主界面上的会话 running 状态，观察宠物是否按预期换动画与冒气泡。
 *
 * 这不是完整的浏览器测试，但能验证「bundle 能加载 → apply 能注册 → 轮询能读到状态 → 状态变化被播报」整条链路。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');
const POLL_MS = Number(/EVENT_POLL_MS = (\d+)/.exec(source)?.[1]); // 从实现里读轮询间隔，改常量不用改测试

// ---- 最小 DOM ----
class Node {
  constructor(tag) {
    this.tag = tag; // 元素名
    this.children = []; // 子节点
    this.attributes = {}; // 属性表
    this.style = {}; // 行内样式
    this.listeners = {}; // 事件监听
  }
  appendChild(child) { // 挂子节点
    if (child === null || child === undefined) return child;
    this.children.push(child);
    child.parentNode = this;
    return child;
  }
  insertBefore(child, ref) { // 插到某个节点之前
    const at = this.children.indexOf(ref);
    if (at < 0) return this.appendChild(child);
    this.children.splice(at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child) { // 摘掉子节点
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); } // 写属性
  removeAttribute(name) { delete this.attributes[name]; } // 删属性
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); } // 记监听
  removeEventListener(type, fn) { // 移除监听
    const list = this.listeners[type] ?? [];
    const at = list.indexOf(fn);
    if (at >= 0) list.splice(at, 1);
  }
  get parentElement() { return this.parentNode ?? null; } // 与浏览器一致：没有父节点时为 null
  querySelectorAll() { // 返回所有后代的扁平列表，够 readDshPhase 找会话节点
    const out = [];
    const collect = (node) => { // 递归收集，直接子节点也算在内
      out.push(node);
      for (const child of node.children) if (child instanceof Node) collect(child);
    };
    for (const child of this.children) if (child instanceof Node) collect(child);
    return out;
  }
  querySelector(sel) { // 让轮询能按 DSH 的真实标记找到会话状态
    if (sel === '[data-chat-running]') return this.descendants?.().find((n) => 'data-chat-running' in n.attributes) ?? null; // 生成中的全局标记
    if (sel === '[class*="turnErrorMessage"], [class*="turnErrorCode"]') return this.descendants?.().find((n) => (n.attributes.class ?? '').includes('turnError')) ?? null; // 失败回合
    return null;
  }
  descendants() { // 扁平列出后代，供上面的选择器使用
    const out = [];
    const walk = (n) => { for (const c of n.children) if (c && typeof c === 'object' && 'children' in c) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  walk(visit) { // 深度遍历自己与后代
    visit(this);
    for (const child of this.children) child.walk?.(visit);
  }
  get textContent() { // 只读拼接文本，够断言用
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent ?? '')).join('');
  }
}

function makeDocument() {
  const root = new Node('body'); // 文档根
  const document = {
    body: root,
    visibilityState: 'visible',
    querySelectorAll: () => [], // bundle 只用来找挂载点，测试里不依赖
    querySelector: () => null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => text,
    addEventListener: () => {},
    removeEventListener: () => {},
    baseURI: 'http://127.0.0.1:1/', // 让 routeUrl 走 http 分支
  };
  return { document, root };
}

// ---- React 桩：只支持 bundle 用到的 Hook 与 createElement ----
function makeReact() {
  let cursor = 0; // 当前渲染走到第几个 hook
  const effects = []; // 挂载后要跑的 effect
  const refs = []; // 持久化的 hook 状态
  let onUpdate = null; // 状态变化时的重渲染回调，由使用方设置
  function useState(initial) {
    const at = cursor++;
    if (!(at in refs)) refs[at] = typeof initial === 'function' ? initial() : initial;
    const set = (next) => {
      const value = typeof next === 'function' ? next(refs[at]) : next; // 支持函数式更新
      if (Object.is(value, refs[at])) return; // 值没变就不重渲染，和 React 行为一致
      refs[at] = value;
      if (onUpdate !== null) onUpdate(); // 通知使用方重渲染并落 DOM
    };
    return [refs[at], set];
  }
  function useRef(initial) {
    const at = cursor++;
    if (!(at in refs)) refs[at] = { current: initial };
    return refs[at];
  }
  function useEffect(fn, deps) {
    const at = cursor++;
    const prev = refs[at];
    const changed = !prev || !deps || !prev.deps || deps.some((dep, i) => dep !== prev.deps[i]);
    refs[at] = { deps };
    if (changed) effects.push(fn);
  }
  const useLayoutEffect = useEffect;
  function createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() };
  }
  return {
    React: { useState, useRef, useEffect, useLayoutEffect, createElement, Fragment: 'Fragment' },
    effects,
    setOnUpdate(fn) { onUpdate = fn; }, // 让外部接管重渲染
    reset() { cursor = 0; effects.length = 0; },
  };
}

// ---- 跑起来 ----
function boot() {
  const { document, root } = makeDocument();
  const react = makeReact();
  let registered = null; // 记录 Pet 组件
  const registry = {}; // localStorage 替身
  let loaded = null; // bundle 提交的注册信息
  const window = {
    document,
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: { getItem: (k) => registry[k] ?? null, setItem: (k, v) => { registry[k] = v; }, removeItem: (k) => { delete registry[k]; } },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    __ModuleLoader__: { load: (registration) => { loaded = registration; } }, // bundle 顶层从 window 上取这个门面
  };
  const timers = []; // 受控定时器队列：测试自己决定何时推进
  const fakeTimeout = (fn, ms) => {
    // 事件轮询的 tick 名字是 tick；用它标记，避免与动画复位定时器混淆
    timers.push({ fn, ms, poll: fn.name === 'tick' || /readDshPhase|EVENT_POLL_MS/.test(fn.toString()) });
    return timers.length;
  }; // 只登记不执行，避免测试卡在真实计时上
  const fakeClear = () => {}; // 清理桩
  const context = {
    window,
    document,
    console,
    setTimeout: fakeTimeout,
    clearTimeout: fakeClear,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Intl,
    URL,
    AbortSignal,
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ ok: false }) }),
    document_: document,
  };
  context.globalThis = context;
  // 暴露关键状态，方便在断言失败时看清原因
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'client.js' });
  assert.ok(loaded, 'bundle 没有调用 __ModuleLoader__.load');
  const exports = loaded.factory(() => react.React); // 工厂只 require('react')
  assert.equal(typeof exports.apply, 'function', 'bundle 没有导出 apply');
  const ctx = {
    effect: (fn) => { fn(); }, // 语言包注册：立即执行一次即可
    locale: {
      bind: () => (key) => `[${key}]`, // 翻译器：原样带方括号返回键名，便于断言
      register: () => () => {},
      subscribe: () => () => {},
    },
    slots: {
      inject: (name, fn) => { fn(); }, // 插槽就绪回调：立即执行，让 register 拿到组件
      register: (meta, component) => { registered = component; },
    },
    remote: {}, // 事件播报不依赖远端
  };
  exports.apply(ctx);
  return { component: registered, react, document, root, window, timers };
}

test('bundle 能在最小环境里加载并注册到 shell.overlay', () => {
  const { component } = boot();
  assert.equal(typeof component, 'function', 'Pet 组件没有注册');
});

test('事件轮询：从空闲到运行会触发表情与气泡', async () => {
  const { component, react, document, timers } = boot();
  // 造一个带会话状态的挂载容器，并让它成为 .dspet-root 的父节点
  const scope = new Node('div'); // 主界面容器：轮询查的是 .dspet-root 的父节点
  const session = new Node('div');
  // 用 DSH 真实的 data-running 标记表示会话状态，而不是虚构的 __dshChat
  scope.appendChild(session);
  const petRoot = new Node('div');
  petRoot.attributes.class = 'dspet-root';
  scope.appendChild(petRoot); // 必须真的挂进去，否则 parentElement 是空的
  document.querySelector = (selector) => (selector === '.dspet-root' ? petRoot : scope.querySelector(selector)); // 根节点给 petRoot，状态查询转给 scope
  document.body.appendChild(scope);

  // 直接调用组件函数，让 hook 跑一遍并收集 effect
  react.reset();
  component({ t: (key) => `[${key}]` });
  for (const fn of react.effects) fn(); // 真实环境里 effect 出错的后果是整只宠物不渲染，所以这里不吞异常

  // 只认事件轮询的 tick：动画复位定时器的毫秒数也可能与轮询相同，不能只看时长
  const nextPoll = () => {
    const at = timers.findIndex((t) => t.ms === POLL_MS && t.poll);
    assert.ok(at >= 0, `队列里没有待执行的轮询：${JSON.stringify(timers.map((t) => t.ms))}`);
    return timers.splice(at, 1)[0].fn;
  };
  const scheduled = (ms) => timers.some((t) => t.ms === ms);
  const dropAllButPoll = () => { // 清掉气泡等定时器，便于下一步断言时区分
    for (let i = timers.length - 1; i >= 0; i -= 1) if (!(timers[i].ms === POLL_MS && timers[i].poll)) timers.splice(i, 1);
  };

  assert.ok(timers.some((t) => t.ms === POLL_MS && t.poll), '没有挂上事件轮询定时器');

  // 第一次 tick：读到空闲，不播任何东西，但必须自我续期
  nextPoll()();
  assert.ok(scheduled(POLL_MS), '轮询没有自我续期');
  assert.ok(!scheduled(4200), '空闲状态不该冒气泡');

  // 会话开始跑：下一次 tick 应当判出「开始思考」并冒气泡
  session.attributes['data-chat-running'] = ''; // 开始跑
  nextPoll()();
  assert.ok(scheduled(4200), '开始思考没有冒气泡');

  // 会话结束：应当判出「完成」并冒气泡
  dropAllButPoll();
  delete session.attributes['data-chat-running']; // 跑完了：标记消失
  nextPoll()();
  assert.ok(scheduled(4200), '运行结束没有冒气泡');
});
