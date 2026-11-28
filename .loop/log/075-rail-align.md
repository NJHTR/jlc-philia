# 第 75 轮 · 导航栏与液体玻璃对齐（根因：两套居中逻辑）

> 用户反馈：「侧边栏就两个一个是消息一个是工作台，但是和那个侧边栏
> 那个没办法对齐……就是有一个液体玻璃的那个东西，要停在那个消息和工作台」

## ⓪ 根因：玻璃组件自己也算了一遍布局

我以前把 `.rail` 当成一个普通容器调它的高度，
但**液体玻璃内部会重新计算 tab 的几何**。读源码
（`public/assets/goose-hyper-glass/liquid-glass.js`，`buildBottomTabs`）：

```js
const TABS_PAD   = (vertical ? 6 : 36) * gooseDP2;
const GLASS_PAD  = 4 * gooseDP2;
const containerH = min(H - 2*TABS_PAD, tabsCount*64 + 2*GLASS_PAD);
const containerY = (H - containerH) / 2;        // ← 容器在玻璃里垂直居中
const glassH     = containerH - 2*GLASS_PAD;
const span       = glassH / tabsCount;          // ← 每项高度
```

而 CSS 里 `.rail-items` 原来是：

```css
top: 50%;
height: min(192px, calc(100% - 24px));
transform: translateY(-50%);   /* ← 我自己也居中了一遍 */
```

**两套居中逻辑各算各的**，只要 rail 高度和组件的期望不一致，
容器位置与 DOM 项位置就会错开——**这就是"没办法对齐"。**

## ① 修法：把高度压到组件的"上限"，让容器无法被居中

`containerH` 有个上限 `tabsCount*64 + 2*GLASS_PAD`。2 项时 = **136**。
只要 `H - 12 <= 136`，即 **H <= 148**：

| 量 | 值 |
|---|---|
| `containerH` | 恒 136 |
| `containerY` | 恒 6（= TABS_PAD，紧贴上下，不再居中） |
| `glassH` | 128 |
| `span` | 64 |

于是取 **`height: 148px`** 作为上限，容器的位置就**锁死**了。

## ② ★ 一个差点写错的细节：`containerH` ≠ `glassH`

第一版我把 `.rail-items` 写成 `top:6; height:136`（照抄 containerH）。
用脚本复算后暴露：

```text
项总高 = 2 × 64 = 128   vs   rail-items 高度 136   → 不一致
```

**136 是容器外框**（含上下各 4px 的 `GLASS_PAD`），
**128 才是真正放 tab 的区域**（`glassH`）。指示器画在 `glassH` 里。

写 136 会让两项各自偏 4px，到第二项就是明显错位。

**修正为 `top: 10px; height: 128px`**（10 = TABS_PAD 6 + GLASS_PAD 4）。

## ③ 三项写死同一套几何

```css
.rail        { height: 148px; }
.rail-items  { top: 10px; height: 128px; }
.rail-item   { flex: 0 0 64px; }   /* 不再是 flex:1 */
```

〔为什么用 `flex: 0 0 64px` 而不是 `flex: 1`〕
`flex:1` 会按容器高度平分，一旦容器高度变了项高就跟着变、
又和 `span` 脱钩。写死 64px 让它与组件公式一一对应。

## ④ 删掉媒体查询里的高度覆盖

原来有一处：

```css
.rail { width: calc(var(--rail-width) - 4px);
        height: min(clamp(260px,34vh,320px), calc(100% - 20px)); ... }
```

**在媒体查询里改高度会让容器重新居中**——那正是错位的来源。

改成只收缩宽度，并注明高度由组件几何决定，不许在这里覆盖。

## ⑤ 验收

```text
npx vite build   → 1.06s
npx vue-tsc -b   → 0 错误
几何复算脚本确认：H=148 → containerH=136 / containerY=6 / span=64
反例确认：H=180/220/300 → containerY=22/42/82（容器被居中 → 指示器飘）
```

**对照图**：`.loop/rail-align.png`
左（H=148）绿框与橙框重合；右（H=300）两者错开——这就是之前对不上的样子。

## ⑥ 遗留

- **`.rail-item` 仍是 `pointer-events: none`**：点击由玻璃组件接管。
  玻璃没加载时导航点不动（第 74 轮已记）。
- **高度写死 148px**：若将来加第三个导航项，`tabsCount*64 + 8 = 200`，
  上限变成 212——**必须同步改三处**（rail 高度、rail-items 高度、item 高度）。
  这是硬编码耦合，目前只有两项，可接受；加项时要一起改。
- 玻璃的拖拽（`gooseTabDrag`）我只读代码没测手感。

## 结果

**PASS**。三处几何与组件公式对齐；
找到并修正了 `containerH` / `glassH` 的混淆（4px × 2 的偏移）；
删掉了媒体查询里会破坏几何的高度覆盖。
