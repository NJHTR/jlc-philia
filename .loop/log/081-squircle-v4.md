# 第 81 轮 · V4 落地：曲率连续圆角（squircle）

> 用户从 6 个对照变体里选了 V4：「内外都 squircle」。
> 计划见 [`.loop/plan-corners.md`](../plan-corners.md)。

## ⓪ 为什么是 V4

对照实验台 `public/corner-lab.html` 里并排渲染了 6 个变体：

| 变体 | 同心误差 | 曲率连续 | 外阴影 |
|---|---|---|---|
| V0 现状 | ❌ 12px | ❌ | ✅ |
| V1 内层 2px | ✅ | ❌ | ✅ |
| V2 外层 30px | ✅ | ❌ | ✅ |
| **V3 外层 squircle** | ❌ | ✅ | ❌（被裁） |
| **V4 内外 squircle** | ✅ | ✅ | ❌（被裁） |
| V5 V2+输入框 20px | ✅ | ❌ | ✅ |

**V4 是唯一同时解决同心 + 曲率的。**

## ① 算法来源（不是猜的）

`phamfoo/figma-squircle` 的 `src/draw.ts`，该文件注释指回：
- Figma 官方博客《Desperately seeking squircles》
- MartinRGB 的原始实现

核心公式（已内联到 `local/src/squircle.ts`）：

```text
p                = (1 + s) * R          角在边上占的长度
arcMeasure       = 90 * (1 - s)         圆弧占的角度
arcLength        = sin(arcMeasure/2) * R * √2
angleAlpha       = (90 - arcMeasure) / 2
p3ToP4Distance   = R * tan(angleAlpha/2)
angleBeta        = 45 * s
c                = p3ToP4Distance * cos(angleBeta)
d                = c * tan(angleBeta)
b                = (p - arcLength - c - d) / 3
a                = 2 * b
```

**关键理解**：曲率连续不是"换一种曲线"，而是
**把圆弧削短（s 越大圆弧越短）、用两段贝塞尔把曲率从 0 平滑补上**。

## ② 为什么必须用 JS，不能纯 CSS

| CSS 能力 | 限制 |
|---|---|
| `border-radius` | 只能画圆弧（G1，曲率在切点跳变） |
| `clip-path` | 需要**具体像素尺寸**才能算路径 |

所以必须 JS 量尺寸 → 算 path → 写 `style.clipPath`。

实现分两层：
- `local/src/squircle.ts` —— 纯数学，零依赖，**可被 node 严格测试**
- `src/lib/squircle-apply.ts` —— 量尺寸、写样式、`ResizeObserver` 重算

## ③ ★ 一个测试写错了我自己抓到

第一版"只含合法命令字符"的测试：

```js
d.replace(/[MLcaZ\s]/g, '').replace(/-?\d+(\.\d+)?/g, '')
```

**先删字母再删数字，负号被留在字符串里 → 测试误报失败。**

改成**逐 token 校验**：每个 token 要么是命令字母、要么是数字。

> 教训：正则剥离式校验容易漏掉分隔符之间的残渣；token 化更可靠。

## ④ 两个技术代价，都如实记录

### 代价 1：`clip-path` 会裁掉 `box-shadow`

CSS 规范：`clip-path` 作用于元素的**渲染结果，包括 box-shadow**。

**这正好解释了实验台里的现象**：V3/V4 我用 `panel.style.boxShadow = 'none'`
显式关掉了阴影——**用户看到并喜欢的 V4，本来就是没有外阴影的**。

> 所以本轮**不额外引入父容器**去救阴影：
> 用户选中了"无外阴影"的那个版本，实现就按那个版本做。
> 补偿：加强内阴影与边框，保证面板边缘清晰、不糊在背景上。

### 代价 2：尺寸变了路径就失效

`path` 是绝对像素值。窗口 resize 后必须重算。

解法：`ResizeObserver` + `requestAnimationFrame` 节流，
且**尺寸没变就不重算**（避免每帧生成路径字符串）。

## ⑤ 实施的三个细节

| 元素 | 半径策略 | 为什么 |
|---|---|---|
| `.chat-view`（外层） | 18px 四角全圆 | 它是完整矩形 |
| `.chat-list`（内层左） | **只圆左两角** 14px | 它与 `.chat-main` 拼成一条完整内层矩形，全圆会在接缝露缝 |
| `.chat-main`（内层右） | **只圆右两角** 14px | 同上 |

`border-radius` **保留作兜底**：JS 未执行的第一帧仍是对的形状；
`clip-path` 生效后 JS 把它置 0，二者不叠加。

## ⑥ 可执行验收

```text
node --test local/dist/test/squircle.test.js  → 18/18
node --test local/dist/test/*.test.js         → 859 tests / 858 pass / 0 fail
npx vue-tsc -b                                → 0 错误
npx vite build                                → 1.15s
构建产物检查：MessagesView-*.js 内含 arcLength 与 clipPath 赋值
```

**18 条几何断言，四条最关键：**

```text
① s=0 精确退化为普通圆角（p=R、arcLength=R、a=b=c=d=0）  ← 实现正确的铁证
② s=1 圆弧归零（arcLength=0、p=2R）
③ s=0.55 的具体数值回归锚点（p=27.9、arcLength=8.81、a=9.23）
④ 预算机制：空间不足时收缩，不画到框外
```

## ⑦ 遗留

- **外阴影确实没了**。若之后觉得面板"不够浮"，正确解法是
  加一层父容器承载 `filter: drop-shadow()`（drop-shadow 作用于父级的
  渲染 alpha，会跟随子元素的 clip 形状）。本轮不做，因为用户已接受无阴影版本。
- **输入框仍是 28px 圆弧**，没有 squircle。它在 28px 小半径下曲率差更明显，
  但用户没提，先不动。
- **气泡仍是 14px 圆弧**，同上。
- **半径语言仍不统一**（999/74/28/18/14/10/6 六种），本轮只解决面板的
  「同心 + 曲率」，统一语言留到下一轮。
- **对照实验台 `public/corner-lab.html` 保留**：以后调圆角可以继续用它验证，
  不必每次改 app.css 试。

## 结果

**PASS**。859 tests / 858 pass / 0 fail；
面板四角实现曲率连续（G2）；内外同心（18−16=2 ≈ 内层 squircle 的等效半径）；
18 条几何断言钉住算法；构建产物确认代码真的进了应用。
