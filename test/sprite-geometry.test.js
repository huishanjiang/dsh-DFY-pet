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

test('v4 帧表的每一帧都落在图集范围内', () => {
  // v4 动作由 spriteStyleOf 计算 backgroundPosition，帧号越界会画出空白
  const clipsSrc = /const CLIPS_V4 = \{([\s\S]*?)\n    \};/.exec(source)?.[1];
  assert.ok(clipsSrc, '找不到 CLIPS_V4 定义');
  const v4Rows = Number(/V4_SHEET_ROWS = (\d+)/.exec(source)?.[1]);
  const cellH = Number(/V4_CELL_H = (\d+)/.exec(source)?.[1]);
  const clipRe = /(\w+):\s*\{\s*row:\s*(\d+),\s*cols:\s*(\d+),\s*frames:\s*(\d+)/g;
  let match;
  let count = 0;
  while ((match = clipRe.exec(clipsSrc)) !== null) {
    const [, name, row, cols, frames] = match;
    const rows = Math.ceil(Number(frames) / Number(cols));
    assert.ok(Number(row) + rows <= v4Rows, `${name} 占用行 ${row}..${Number(row) + rows - 1}，超出图集 ${v4Rows} 行`);
    assert.ok((Number(row) + rows) * cellH <= v4Rows * cellH, `${name} 越出图集高度`);
    count += 1;
  }
  assert.ok(count >= 3, `只解析到 ${count} 个 v4 动作，检查逻辑可能失效`);
});

test('v4 帧表的每帧时长与帧数一致', () => {
  const clipsSrc = /const CLIPS_V4 = \{([\s\S]*?)\n    \};/.exec(source)?.[1] ?? '';
  const clipRe = /(\w+):\s*\{([^}]*)\}/g;
  let match;
  while ((match = clipRe.exec(clipsSrc)) !== null) {
    const [, name, body] = match;
    const frames = Number(/frames:\s*(\d+)/.exec(body)?.[1]);
    const times = /times:\s*\[([^\]]*)\]/.exec(body)?.[1];
    if (times === undefined) continue;
    const list = times.split(',').map((x) => x.trim()).filter(Boolean);
    assert.equal(list.length, frames, `${name} 的 times 数量 ${list.length} 与 frames ${frames} 不一致`);
    for (const t of list) assert.ok(Number(t) >= 40, `${name} 有一帧时长 ${t}ms 过短，会像闪帧`);
  }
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
  // backgroundPosition 用绝对行号，backgroundSize 必须是整张图集，否则浏览器会按错误比例缩放导致取错帧
  const fnSrc = /function spriteStyleOf[\s\S]*?\n    \} \/\/ 结束精灵样式/.exec(source)?.[0];
  assert.ok(fnSrc, '找不到 spriteStyleOf');
  assert.match(fnSrc, /V4_CELL_W \* 6/, 'backgroundSize 的宽度应是整张图集的 6 列');
  assert.match(fnSrc, /V4_CELL_H \* V4_SHEET_ROWS/, 'backgroundSize 的高度应是整张图集的行数');

  // 抽出纯函数求值，逐帧检查坐标不越界
  const rows = Number(/V4_SHEET_ROWS = (\d+)/.exec(source)?.[1]);
  const consts = ["const V4_CELL_W = 144;", "const V4_CELL_H = 168;", `const V4_SHEET_ROWS = ${rows};`, "const SPRITE_STYLE_V4 = { backgroundImage: 'v4' };", "const SPRITE_STYLE = { backgroundImage: 'legacy' };"];
  const clipsSrc = /const CLIPS_V4 = \{[\s\S]*?\n    \};/.exec(source)?.[0];
  assert.ok(clipsSrc, '找不到 CLIPS_V4');
  const build = new Function(`${consts.join('\n')}\n${clipsSrc}\n${fnSrc}\nreturn spriteStyleOf;`)();
  for (const [name, def] of Object.entries({ think: 8, nod: 4, sleep: 16 })) {
    for (let f = 0; f < def; f += 1) {
      const style = build(name, f);
      const size = /(\d+)px (\d+)px/.exec(style.backgroundSize);
      const pos = /(-?\d+)px (-?\d+)px/.exec(style.backgroundPosition);
      assert.ok(size && pos, `${name} 第 ${f} 帧缺少尺寸或坐标`);
      assert.ok(Math.abs(Number(pos[1])) + 144 <= Number(size[1]), `${name} 第 ${f} 帧横向越出图集`);
      assert.ok(Math.abs(Number(pos[2])) + 168 <= Number(size[2]), `${name} 第 ${f} 帧纵向越出图集`);
    }
  }
});
