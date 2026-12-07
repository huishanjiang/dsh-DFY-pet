# 上游动画清单（codex-deepseek-pet v4）

本文件整理上游开源库 [YunYueSama/codex-deepseek-pet](https://github.com/YunYueSama/codex-deepseek-pet)
当前 `main` 分支提供的全部动画资源，供后续选型参考。

> 数据来源：GitHub API 拉取的仓库树、`assets/whale/v4/manifest.v4.json`、
> `packages/core/motion.js`（2026-12-04 最后推送）。上游改动后请重新核对。

## 版本状态

| 项 | 值 |
|---|---|
| 默认分支 | `main`，最后推送 2026-12-04 |
| 最新 git tag | `v3.1.0-preview.10`（另有 v3.0.0、v2.2.0、v2.1.0、v1.x） |
| README 标注版本 | **V2.0.4**（落后于 git 树） |
| 素材代号 | **v4**（`assets/whale/v4/`） |
| 许可证 | 大肥鱼项目署名许可 1.0（非 MIT，需署名） |

**关键差异**：git 树里的素材（v4）比 README 口中的 V2.0.4 新。我们用的是更早的
`spritesheet-web.webp`（8 列 × 9 行），v4 是重新绘制并拆分成独立图集的版本。

## 图集清单（19 个）

三档尺寸，均为 `-192` / `-256` / `-512` 后缀：

| 图集 | 帧 | 画布(192 档) | 列数 | 大小 | 内容 |
|---|---:|---|---:|---:|---|
| `idle-front` | 2 | 384×192 | 2 | 53 KB | 正面站姿：睁眼 / 闭眼 |
| `motion-turn` | 33 | 768×768 | 4 | 839 KB | 向右转身过渡 |
| `motion-turn-left` | 33 | 768×768 | 4 | 794 KB | 向左转身过渡 |
| `inbetween-jump` | 23 | 768×768 | 4 | 591 KB | 跳跃全流程补间 |
| `inbetween-walk` | 32 | 768×768 | 4 | 768 KB | 行走步态 |
| `inbetween-sleep` | 16 | 768×768 | 4 | 418 KB | 打哈欠 → 坐下 → 闭眼 → 躺平蜷缩 |
| `dense-idle` | 8 | 768×384 | 4 | 214 KB | 待机小动作：重心转移、伸展、呼吸 |
| `dense-wave` | 19 | 768×384 | 4 | 474 KB | 挥手 |
| `dense-dance` | 19 | 768×384 | 4 | 487 KB | 跳舞 |
| `dense-eat` | 32 | 768×384 | 4 | 883 KB | 吃 token / 饭团 |
| `dense-sneak` | 32 | 768×384 | 4 | 852 KB | 偷偷吃零食 |
| `story-hum` | 32 | 768×768 | 4 | 783 KB | 哼歌小剧情 |
| `story-meal` | 32 | 768×768 | 4 | 824 KB | 吃饭小剧情 |
| `story-token` | 32 | 768×768 | 4 | 846 KB | 玩 token 方块小剧情 |
| `story-tail` | 18 | 768×768 | 4 | 462 KB | 单独摆尾 |
| `work-think` | 8 | 768×384 | 4 | 218 KB | **托腮思考** |
| `work-feedback` | 13 | 768×768 | 4 | 362 KB | **工作反馈**：查词典、抄写、等待、核对、点头 |
| `expressions` | 8 | 768×384 | 4 | 197 KB | **表情**：挑眉、困惑、撒娇 |
| `actions` | 6 | 768×384 | 4 | 169 KB | **姿态表情**：平静 / 鼓腮 / 仰笑 / 生气 / 张嘴 |

合计约 10 MB（192 档）。另有 `v4/hitmasks.bin`（199 KB，点击命中遮罩）。

**帧索引规则**：`index = row * 4 + col`。`idle-front` 例外，是 2 列 × 1 行。

## 动作片段（42 个 clip）

`manifest.v4.json` 把上面的图集编排成 42 个可直接播放的 clip。
`loop` = 循环，`hold` = 停在末帧，`once` = 播完回到待机。

### 待机与身体动作

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `idle` | 1 | 1000 ms | loop | idle-front |
| `breathe` | 1 | 1100 ms | once | idle-front |
| `shift` | 7 | 615 ms | once | dense-idle |
| `settle` | 5 | 580 ms | once | dense-idle |
| `stretch` | 7 | 810 ms | once | dense-idle |
| `story-recover` | 1 | 100 ms | once | idle-front |

### 移动与跳跃

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `jump` | 23 | 1195 ms | once | inbetween-jump |
| `land` | 9 | 605 ms | once | inbetween-jump |
| `drag` | 1 | 100 ms | hold | inbetween-jump |
| `fall` | 1 | 100 ms | hold | inbetween-jump |
| `left` | 32 | 960 ms | loop | inbetween-walk |
| `right` | 32 | 960 ms | loop | inbetween-walk |
| `stop-left` | 9 | 420 ms | once | motion-turn-left |
| `stop-right` | 9 | 420 ms | once | motion-turn |

### 交互反应

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `wave` | 16 | 1135 ms | once | dense-wave |
| `happy` | 16 | 1135 ms | once | dense-wave |
| `dance` | 16 | 1420 ms | once | dense-dance |
| `tail-sway` | 16 | 1200 ms | once | story-tail |

### 睡觉

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `sleep` | 16 | 2410 ms | hold | inbetween-sleep |
| `curl` | 16 | 2410 ms | hold | inbetween-sleep |
| `wake` | 14 | 1455 ms | once | inbetween-sleep |

### 吃东西

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `eat` | 32 | 1689 ms | once | dense-eat |
| `satisfied` | 4 | 510 ms | once | dense-eat |
| `sneak` | 32 | 1630 ms | once | dense-sneak |
| `hungry` | 4 | 960 ms | once | actions |

### 小剧情

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `hum` | 32 | 2495 ms | once | story-hum |
| `meal-break` | 32 | 2640 ms | once | story-meal |
| `token-game` | 32 | 2580 ms | once | story-token |

### 工作反馈（事件播报器重点）

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `think` | 6 | 965 ms | hold | work-think |
| `waiting` | 5 | 1140 ms | hold | work-feedback |
| `dictionary` | 4 | 620 ms | hold | work-feedback |
| `recheck` | 3 | 720 ms | hold | work-feedback |
| `understood` | 6 | 1060 ms | once | work-feedback |

### 表情

| clip | 帧数 | 时长 | 模式 | 用到的图集 |
|---|---:|---:|---|---|
| `proud` | 4 | 1400 ms | once | actions |
| `protest` | 5 | 900 ms | once | actions |
| `sad` | 4 | 1800 ms | once | actions |
| `surprise` | 4 | 720 ms | hold | actions |
| `shock` | 5 | 950 ms | once | actions + expressions |
| `pout` | 5 | 1150 ms | once | actions + expressions |
| `sorry` | 4 | 1200 ms | once | actions + expressions |
| `peek` | 6 | 1330 ms | once | actions + expressions |
| `review` | 1 | 1000 ms | hold | expressions |

## 逐帧时长

manifest 的 `times` 是每帧停留毫秒数。几组值得参考的（来自 `motion.js`）：

```text
wave      [80,70,65,65, 70,65,65,65,65,70, 65,65,70,75,80,100]  （抬手→挥→放下）
jump      [65,85,90, 45,45,50,65,65,50,45,45, 65,70, 60,65,70,100]
sleep     [130,155,195,135, 125,135,165, 145, 130,115,110,110,110,115,140, 395]
think     [100,110,140,300,95,220]
```

## 与旧版 `motion.js` 的不一致

上游 `packages/core/motion.js` 是过渡期代码，**不能直接信**：

1. 文件头部仍引用 `motion-basic`、`motion-extra`、`legacy`、`dense-jump`，
   这些图集在仓库里**已经不存在**；
2. 文件后半段的 `clips.wave`、`clips.jump`、`clips.sleep` 等已改写成 v4 时间线
   （覆盖了前面旧的 `clip()` 定义），属于“旧值残留 + 新值覆盖”的写法；
3. `clips.think` 前半段用的是 `story-token`，后半段才改回 `work-think`。

**结论**：以 `manifest.v4.json` 的 clip 表 + 上面这张逐帧时长表为准。

## 与本插件的关系

我们现在只用了**旧版图集 3 行**（idle 6 帧 / wave 4 帧 / jump 5 帧），
并且播放方式是 CSS `steps()`：

| 我们的实现 | 位置 |
|---|---|
| 精灵图集 data URI | `client.js` 的 `SHEET` 常量 |
| 尺寸常量 | `PET_WIDTH = 144`、`PET_HEIGHT = 168` |
| CSS 播放 | `.dspet-anim-idle`、`.dspet-anim-wave`、`.dspet-anim-jump` |
| 播放入口 | `client.js` 的 `playAnim(name)` |

若接入 v4 素材，需要先把 `steps()` 换成一个按累计毫秒定位帧的帧表播放器，
否则无法表达 `loop` / `hold` / 不等长帧时长这三类语义。
