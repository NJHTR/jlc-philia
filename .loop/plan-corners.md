# 圆角打磨 · 开发计划

> 问题（用户）：「在直线和圆角转弯的地方感觉上有一点突兀」
> 目标：定位突兀的真实来源，而不是凭感觉调数值。

---

## 0. 已知事实（已核实）

### 0.1 当前半径清单

| 元素 | radius | padding | 备注 |
|---|---|---|---|
| `.view.chat-view`（外层） | **18px** | **16 / 18px** | 半透明玻璃壳 |
| `.chat-list` / `.chat-main`（内层） | **14px** | — | `.93` 实心面 |
| `.composer` | **28px** | — | 悬浮胶囊 |
| `.bubble` | **14px** | 14/18 | |
| `.rail` | **74px / 999px** | — | 纯胶囊 |
| `.search-small` | 10px | | |
| `.composer-tools button` | 6px | | |

### 0.2 ★ 同心误差（最硬的证据）

```text
同心要求：内层半径 = 外层半径 − 内边距
         = 18 − 16 = 2px
实际内层：14px
误差：12px   ← 比"圆弧 vs 超椭圆"的差异大得多
```

**数学后果**：两条弧不同心 → 转角处空隙宽度**沿弧变化**（0 → 12 → 0）→ 视觉上"转角变宽"。

### 0.3 曲率不连续（G2）

CSS `border-radius` = 一段圆弧，曲率在切点从 0 瞬跳到 `1/R`。
Figma/Apple 用「圆弧 + 两段贝塞尔」让曲率连续。

### 0.4 GitHub 上的实现（已找到）

| 项目 | 作用 |
|---|---|
| `phamfoo/figma-squircle` | **核心算法**（TS，生成 SVG path） |
| `sanalabs/corner-smoothing` | 网页封装，用 `clip-path`（**已知会裁阴影**） |
| `PavelLaptev/css-houdini-squircle` | Houdini `paint` 版 |

**Figma 的实际公式**（`draw.ts`，注释指回 Figma 博客 + MartinRGB）：

```js
let p = (1 + cornerSmoothing) * cornerRadius
const arcMeasure      = 90 * (1 - cornerSmoothing)
const arcSectionLength= sin(arcMeasure/2) * R * sqrt(2)
const angleAlpha      = (90 - arcMeasure) / 2
const p3ToP4Distance  = R * tan(angleAlpha / 2)
const angleBeta       = 45 * cornerSmoothing
const c = p3ToP4Distance * cos(angleBeta)
const d = c * tan(angleBeta)
let b = (p - arcSectionLength - c - d) / 3
let a = 2 * b
```

**关键**：`s=0` → 圆弧占 90°（就是普通圆角）；`s=1` → 圆弧占 0°，全由贝塞尔构成。

---

## 1. 待验证的五个变体

| 变体 | 做法 | 解决什么 | 代价 |
|---|---|---|---|
| **V0** | 现状（基线） | — | — |
| **V1** | 内层半径 → **2px**（同心） | 同心误差 | 内层几乎变方 |
| **V2** | **外层半径 → 30px**（内层仍 14px，同心） | 同心误差，**且保留内层圆角感** | 外层更圆 |
| **V3** | 外层改 `clip-path` squircle `s=0.55` | 曲率连续 | **裁掉 box-shadow** |
| **V4** | V2 + 内层也做 squircle | 同心 + 曲率都解决 | 复杂度最高 |

**V2 是我在写计划时想到的第三个方案**：与其把内层压平，
不如**把外层放大到 `内层 + padding = 14 + 16 = 30px`**。

> 这样同心成立，**内层的 14px 圆角感完全保留**。
> V1 和 V2 是同一约束的两种解，必须都试。

---

## 2. 验证方式：真实浏览器对照页

**不用 Python 猜**（我之前那样做过，结果和实际渲染有偏差）。

建一个 `public/corner-lab.html`，每个变体渲染一个**完整的界面片段**
（外层 + padding + 内层 + 一条气泡 + 输入框），用真实 CSS 值。
用户直接打开比较。

**验收标准**：用户能指出「哪个不突兀」，且能说出是**转角**还是**气泡**还是**输入框**。

---

## 3. 执行顺序

1. ✅ 建对照页（V0–V4 并排）
2. 用户选定
3. 把选定的方案落到 `src/styles/app.css`
4. 全量测试 + build + 我把关键数值写成注释（为什么是这个值）
5. 写 `.loop/log/`

## 4. 明确不做

- **不引依赖**：`figma-squircle` 的公式只有 ~40 行，直接内联，不加 npm 包
- **不改 DOM 结构**：先只动 CSS 与（必要时）一个 path 生成函数
- **不为了圆角牺牲阴影**：如果 `clip-path` 裁阴影，必须找到承载阴影的方案，
  否则宁可不上 squircle

---

## 5. 风险

| 风险 | 应对 |
|---|---|
| `clip-path` 裁掉外阴影 | 阴影由外层容器承载，内层做 clip |
| squircle 在 `border` 上表现差 | 用嵌套双层（外层边框色 + 内层底色），`corner-smoothing` 就是这么做的 |
| 半径语言仍混乱 | 本轮只解决"突兀"，统一语言留到下一轮 |
