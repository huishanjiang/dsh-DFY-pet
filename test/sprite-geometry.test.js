/**
 * 精灵图集几何检查：确认所有背景定位都落在图集范围内。
 *
 * 这个 bug 已经出现过两次——把 background-position 写超出图集右边界，
 * 精灵会绘制成空白，表现成「宠物整只消失」。这里用测试守住。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', 'client.js'), 'utf8');

// 从 CSS 里读真实几何参数，避免和实现脱节
const cellWidth = Number(/^\.dspet-sprite \{[^}]*?width: (\d+)px/m.exec(source)?.[1]);
const cellHeight = Number(/^\.dspet-sprite \{[^}]*?height: (\d+)px/m.exec(source)?.[1]);
const sheet = /background-size: (\d+)px (\d+)px/.exec(source);
const sheetWidth = Number(sheet?.[1]);
const sheetHeight = Number(sheet?.[2]);

const cols = sheetWidth / cellWidth; // 列数
const rows = sheetHeight / cellHeight; // 行数
const maxX = -(cols - 1) * cellWidth; // 最右一列的合法偏移
const maxY = -(rows - 1) * cellHeight; // 最下一行的合法偏移

test('图集几何参数能被正确读出', () => {
  assert.ok(Number.isFinite(cellWidth) && cellWidth > 0, '读不到精灵宽度');
  assert.ok(Number.isFinite(sheetWidth) && sheetWidth > 0, '读不到图集尺寸');
  assert.equal(sheetWidth % cellWidth, 0, '图集宽度不是单元格宽度的整数倍');
  assert.equal(sheetHeight % cellHeight, 0, '图集高度不是单元格高度的整数倍');
});

/** 判断一个 background-position 是否落在图集内。 */
function inBounds(x, y) {
  return x <= 0 && x >= maxX && y <= 0 && y >= maxY;
}

test('单次播放的 CSS 动画，终点落在图集内', () => {
  // 用 forwards 会停住，或用 steps(N) 单次播放时，终点就是最后显示的那一帧，越界会画成空白。
  // 无限循环（idle）的终点只是循环回绕点，不参与这里的检查。
  const animRe = /@keyframes (dspet-sheet-[a-z]+)\s*\{([\s\S]*?)\n\}/g;
  const ruleOf = (name) => new RegExp(`\\.dspet-anim-${name.replace('dspet-sheet-', '')}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? '';
  let match;
  let checked = 0;
  while ((match = animRe.exec(source)) !== null) {
    const [, name, body] = match;
    const usage = ruleOf(name);
    if (/infinite/.test(usage)) continue; // 无限循环不受终点约束
    const to = /to\s*\{[^}]*?background-position:\s*(-?\d+)(?:px)?\s+(-?\d+)(?:px)?/.exec(body);
    if (to === null) continue;
    const x = Number(to[1]);
    const y = Number(to[2]);
    assert.ok(inBounds(x, y), `@keyframes ${name} 是单次播放，终点 ${x}px ${y}px 越出图集会画成空白`);
    checked += 1;
  }
  assert.ok(checked > 0, '没有解析到任何单次播放的关键帧');
});

// 从 client.js 里取出 v4 帧表与图集尺寸，用真实数据检查，避免测试和实现脱节
function readV4Data() {
  const clipsRaw = /const CLIPS_V4 = \{([\s\S]*?)\n    \};/.exec(source)?.[1]; // 帧表对象内容
  assert.ok(clipsRaw, '找不到 CLIPS_V4 定义'); // 结构变了要立刻发现
  const sheetsRaw = /const V4_SHEETS = \[([\s\S]*?)\n    \];/.exec(source)?.[1]; // 图集数组内容
  assert.ok(sheetsRaw, '找不到 V4_SHEETS 定义'); // 结构变了要立刻发现
  const idleRaw = /const IDLE_FRONT = \{([\s\S]*?)\};/.exec(source)?.[1]; // 待机帧定义
  assert.ok(idleRaw, '找不到 IDLE_FRONT 定义'); // 结构变了要立刻发现
  const clips = new Function(`return {${clipsRaw}\n};`)(); // 帧表是纯字面量，直接求值
  const sheets = new Function('SHEET_V4', 'SHEET_V4_IDLE', 'SHEET_V4_FRONT', `return [${sheetsRaw}\n];`)('sheet-0', 'sheet-1', 'sheet-2'); // 用占位字符串替换图集 data URI
  const idleFront = new Function(`return {${idleRaw}\n};`)(); // 待机帧表是纯字面量，直接求值
  return { clips, sheets, idleFront }; // 返回给各断言使用
}

test('v4 帧表的每一帧都落在所属图集范围内', () => {
  // v4 动作由 spriteStyleOf 计算 backgroundPosition，格子越界会画出空白
  const { clips, sheets } = readV4Data(); // 真实帧表与图集尺寸
  let count = 0; // 检查过的动作数
  for (const [name, clip] of Object.entries(clips)) { // 逐个动作检查
    const sheet = sheets[clip.sheet]; // 这个动作所用的合成图集
    assert.ok(sheet, `${name} 引用了不存在的图集 ${clip.sheet}`); // 图集下标必须有效
    for (const [i, cell] of clip.cells.entries()) { // 逐个帧表步数检查
      assert.ok(Number.isInteger(cell) && cell >= 0 && cell < sheet.cols * sheet.rows, `${name} 第 ${i} 帧格子 ${cell} 超出图集 ${sheet.cols}×${sheet.rows}`); // 越界会画出空白
    } // 结束步数检查
    count += 1; // 记录一个通过检查的动作
  } // 结束动作遍历
  assert.equal(count, 9, 'v4 动作数量应为旧三套 + 醒来 + 五个待机动作'); // 防止解析逻辑失效
});

test('待机 idle-front 三帧落在所属图集范围内', () => {
  const { sheets, idleFront } = readV4Data(); // 真实图集与待机帧定义
  const sheet = sheets[idleFront.sheet]; // 待机所属图集
  assert.ok(sheet, `待机引用了不存在的图集 ${idleFront.sheet}`); // 图集下标必须有效
  assert.equal(sheet.cols, 3, '待机图集应为 3 列'); // 三格横排
  assert.equal(sheet.rows, 1, '待机图集应为 1 行'); // 只有一行
  assert.deepEqual(idleFront.cells, [0, 1, 2], '待机三格应为睁眼 / 闭眼 / 半闭'); // 帧序不能错位
  for (const [i, cell] of idleFront.cells.entries()) { // 逐个待机格检查
    assert.ok(Number.isInteger(cell) && cell >= 0 && cell < sheet.cols * sheet.rows, `待机第 ${i} 格 ${cell} 超出图集`); // 越界会画出空白
  } // 结束逐格检查
});

test('v4 帧表的每帧时长与帧数一致', () => {
  const { clips } = readV4Data(); // 真实帧表
  for (const [name, clip] of Object.entries(clips)) { // 逐个动作
    assert.equal(clip.times.length, clip.cells.length, `${name} 的 times 数量 ${clip.times.length} 与 cells ${clip.cells.length} 不一致`); // 步数必须一一对应
    for (const t of clip.times) assert.ok(Number(t) >= 40, `${name} 有一帧时长 ${t}ms 过短，会像闪帧`); // 过短会像闪帧
  } // 结束动作遍历
  const expected = { think: 8, nod: 4, sleep: 16, wake: 14, stretch: 8, shift: 7, curtsy: 10, sneak: 32, mealBreak: 32 }; // 本次接入动作的预期步数
  for (const [name, frames] of Object.entries(expected)) assert.equal(clips[name]?.cells.length, frames, `${name} 的帧数不符合预期`); // 防止接错片段
});

test('带 forwards 的动画终点不能越过图集', () => {
  // forwards 会把动画停在终态，终点越界就会画出空白
  const animRe = /animation:\s*(dspet-sheet-[a-z]+)[^;]*?forwards/g;
  let match;
  while ((match = animRe.exec(source)) !== null) {
    const framesName = match[1];
    const block = new RegExp(`@keyframes ${framesName} \\{([^}]*)\\}`, 'g').exec(source)?.[1] ?? '';
    const to = /to\s*\{[^}]*?background-position:\s*(-?\d+)(?:px)?\s+(-?\d+)(?:px)?/.exec(block);
    assert.ok(to, `${framesName} 找不到终点`);
    const x = Number(to[1]);
    const y = Number(to[2]);
    assert.ok(inBounds(x, y), `${framesName} 用 forwards 停在 ${x}px ${y}px，已越出图集，会把宠物画成空白`);
  }
});

test('诊断入口里的版本号与 package.json 一致', () => {
  // 这个版本号给用户确认「浏览器加载的是不是新 bundle」，脱节会给出误导性结论
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  const diag = /version: '([^']+)', \/\/ 与 package\.json 对齐/.exec(source)?.[1];
  assert.ok(diag, '诊断入口里找不到版本号');
  assert.equal(diag, pkg.version, `诊断版本号 ${diag} 与 package.json 的 ${pkg.version} 不一致`);
});

test('v4 精灵样式使用整张图集的尺寸，且坐标在范围内', () => {
  // backgroundPosition 用绝对格子坐标，backgroundSize 必须是整张图集，否则浏览器会按错误比例缩放导致取错帧
  const fnSrc = /function spriteStyleOf[\s\S]*?\n    \} \/\/ 结束精灵样式/.exec(source)?.[0];
  assert.ok(fnSrc, '找不到 spriteStyleOf');
  assert.match(fnSrc, /V4_CELL_W \* sheet\.cols/, 'backgroundSize 的宽度应是整张图集的列数');
  assert.match(fnSrc, /V4_CELL_H \* sheet\.rows/, 'backgroundSize 的高度应是整张图集的行数');

  const { clips, sheets, idleFront } = readV4Data(); // 真实帧表与图集尺寸
  const clipsSrc = /const CLIPS_V4 = \{[\s\S]*?\n    \};/.exec(source)?.[0]; // 完整字面量
  const sheetsSrc = /const V4_SHEETS = \[[\s\S]*?\n    \];/.exec(source)?.[0]; // 完整字面量
  const idleSrc = /const IDLE_FRONT = \{[\s\S]*?\};/.exec(source)?.[0]; // 待机帧定义
  assert.ok(clipsSrc && sheetsSrc && idleSrc, '找不到 CLIPS_V4、V4_SHEETS 或 IDLE_FRONT');
  const build = new Function(`
    const V4_CELL_W = 144;
    const V4_CELL_H = 168;
    const SPRITE_STYLE = { backgroundImage: 'legacy' };
    const SHEET_V4 = 'v4';
    const SHEET_V4_IDLE = 'v4-idle';
    const SHEET_V4_FRONT = 'v4-front';
    ${sheetsSrc}
    ${idleSrc}
    ${clipsSrc}
    ${fnSrc}
    return spriteStyleOf;
  `)(); // 用占位图集求出每帧样式
  const cases = Object.entries(clips).map(([name, clip]) => [name, clip.cells.length]); // 常规 v4 动作的帧数
  cases.push(['idle', idleFront.cells.length]); // 待机也走 v4 图集样式
  for (const [name, frameCount] of cases) { // 逐个动作
    for (let f = 0; f < frameCount; f += 1) { // 逐帧检查
      const style = build(name, f); // 取该帧的样式
      const size = /(\d+)px (\d+)px/.exec(style.backgroundSize); // 整张图集尺寸
      const pos = /(-?\d+)px (-?\d+)px/.exec(style.backgroundPosition); // 当前格子偏移
      assert.ok(size && pos, `${name} 第 ${f} 帧缺少尺寸或坐标`); // 样式必须完整
      assert.ok(Math.abs(Number(pos[1])) + 144 <= Number(size[1]), `${name} 第 ${f} 帧横向越出图集`); // 横向越界会空白
      assert.ok(Math.abs(Number(pos[2])) + 168 <= Number(size[2]), `${name} 第 ${f} 帧纵向越出图集`); // 纵向越界会空白
    } // 结束逐帧检查
  } // 结束动作遍历
  assert.ok(sheets.length >= 3, '应同时包含旧图集、待机小动作图集与待机眨眼图集'); // 新素材确实接入
});
