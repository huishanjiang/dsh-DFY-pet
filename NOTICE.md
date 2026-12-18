# 素材来源与许可 / Attribution

## 角色与美术

本插件使用的是 DeepSeek 社区二创形象「大肥鱼 / 鲸鱼娘」，不是 DeepSeek 官方形象，
也未获得 DeepSeek 官方认可或代言。

- **角色形象、立绘与逐帧动画：YunYueSama**
  - 仓库：<https://github.com/YunYueSama/codex-deepseek-pet>
  - 许可：大肥鱼项目署名许可 1.0（自定义许可，非标准 MIT），全文见同目录 `LICENSE`
- **鲸鱼娘原始角色形象：上善无形（上善）**
  - Bilibili：<https://space.bilibili.com/4456176>
- **加入 DeepSeek 元素的女仆鲸鱼娘二次设计：ZipZipPipe**
  - Bilibili：<https://space.bilibili.com/4168597>
  - Pixiv《AI娘化》：<https://www.pixiv.net/artworks/148186519>
- **社区设定图整理：xiaoweigen**
  - 仓库：<https://github.com/xiaoweigen/deepseek-dafeiyu-assets>（CC BY-NC-SA 4.0）

上游角色、前序设计和参考图的相关权利归各自权利人所有；本插件只使用
YunYueSama 仓库中由其授权的新增贡献。

## 本插件对素材的修改

1. 从 `codex-deepseek-pet/spritesheet-web.webp`（1536×1872，8 列 × 9 行，
   单元格 192×208）中截取三行动画：
   - 第 1 行 `idle`：6 帧
   - 第 4 行 `waving`：4 帧
   - 第 5 行 `jumping`：5 帧
2. 每格裁去四周透明留白（统一裁切框 `24,32,168,200`，单元格 144×168），
   按 6 列 × 3 行重新拼接为 `assets/pet-sheet.webp`（WebP，质量 90）。
3. 为适配 Harness Web 插件的单文件客户端，将该图集以 data URI 内嵌进
   `client.js`；运行时用 CSS `steps()` 逐帧播放，未改动角色本身。
4. **新增 v4 专属动作（v2.12.0 起）**：从同一仓库 `assets/whale/v4/` 取三张
   256px 档图集，用于事件播报：
   - `work-think-256.webp`：取第 0–7 帧作为「思考」；
   - `work-feedback-256.webp`：取第 8–11 帧作为「点头确认」；
   - `inbetween-sleep-256.webp`：取第 0–15 帧作为「睡着」。

   处理方式：每套动作用 256px 档素材，以**该套第 0 帧的站姿高度**为基准统一缩放到
   158px（现有素材的角色高度），同一套内所有帧共用这一个比例（因此躺下的帧会按真实
   比例变小），水平居中、脚底对齐到 y=165；再按 `think`(6 列) / `nod`(4 列) /
   `sleep`(6 列) 分三段拼成一张 `864×1008`（6 行）的图集，导出 WebP（质量 92），
   以 data URI 内嵌。
   运行时用帧表按累计毫秒定位帧，不再依赖 CSS `steps()`。

   **v2.17.0 追加待机小动作、醒来过渡与 v4 待机眨眼**：
   - 新增一张合成图集（`864×1176`，6 列 × 7 行，144×168 单元格，WebP 质量 92）：
     从 `relax-256.webp` 取第 0–15 帧（伸懒腰用 0–7，整理裙摆用 `0, 8–15, 0`）；
     从 `dense-idle-256.webp` 取第 0–3 格（换重心，对应原帧 `0, 3, 6, 8`）；
     从 `dense-sneak-256.webp` 取第 0–7 格（偷吃，按上游时间线重复引用成 32 步）；
     从 `story-meal-256.webp` 取第 0–13 帧（吃饭团，同样重复引用成 32 步）。
     处理方式沿用上一段：各图集以第 0 帧站姿高度统一缩放到 158px、水平居中、脚底对齐 y=165。
   - 醒来 `wake` 不新增素材：直接倒序复用已内嵌 `inbetween-sleep` 的 14 格
     （`sleep` 的第 15→…→1、0 格），逐帧时长照上游 `manifest.v4.json`。
   - 默认待机 `idle` 改用 `idle-front-256.webp`：取第 0–2 帧（睁眼、闭眼、半闭），
     同样缩放对位后拼成 3 列 × 1 行的小图集（`432×168`，144×168 单元格，WebP 质量 92），
     以 data URI 内嵌；默认停在睁眼首帧，眨眼由独立定时器随机切换 `2→1→2→0`。
5. 插件图标 `icon.png` 由同一仓库的 `build/icon.png` 缩放至 256×256 并压缩。
6. 立绘背景、角色设定、配色和服装均未改动。

## 许可要求

依据 `LICENSE`（大肥鱼项目署名许可 1.0）：

- 必须保留署名：作者 **YunYueSama** 与仓库地址
  <https://github.com/YunYueSama/codex-deepseek-pet>；
- 分发素材或其实质性部分时保留完整许可文本（本仓库 `LICENSE`）；
- 修改后注明经过修改（见上一节）。

参考署名：

```text
作者：YunYueSama
仓库：https://github.com/YunYueSama/codex-deepseek-pet
```
