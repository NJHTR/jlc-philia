# 第 78 轮 · 修层级：输入框被消息气泡遮挡

> 用户：「这个输入框居然会被消息气泡遮挡到，感觉上需要调整一下层级」

## ⓪ 根因：第 73 轮那条规则的副作用

第 73 轮为了让**纸纹压在文字之下**，加了：

```css
.messages > * { position: relative; z-index: 1; }
```

于是每条消息条目都是 `z-index: 1` 的**定位元素**。

而 `.composer` 只写了 `position: absolute`、**没写 z-index**（等价 0）。

> **0 < 1 → 气泡盖住输入框。**

## ① 为什么不"削"别人，而是"抬"输入框

**反例**：如果把 `.messages > *` 的 z-index 去掉，纸纹（在 `.messages`
背景层）就会浮到文字上面——第 73 轮那个问题会回来。

> **正确的修法不是削别人，而是给输入框一个更高的层级。**

## ② 层级规划（写进注释，不只给数字）

```text
0   纸纹 / 面板背景
1   消息条目（含气泡）
3   悬浮输入框（.composer / .composer-error）
2   留给将来"消息与输入框之间"的东西（比如未读分隔线）
```

用 `3` 而不是 `9999`：层级要可读，编号要能看出顺序。

`composer-error` 也给了 `position: relative; z-index: 3` ——
它在 DOM 里排在 `.composer` 之前，不加层级会被后面的消息条目盖住。

## ③ ★ 顺手补上第 77 轮留下的缺口：留白联动

第 77 轮我记了：

> 「输入框长高时会盖住更多内容。`resizeComposer` 最高允许 142px，
> 而底部留白是固定的 116px。」

**层级修好之后，这个缺口变得更明显**：以前是气泡盖输入框，
现在是**输入框盖气泡**——仍然不可接受。

### 做法：JS 写变量，CSS 消费

```css
/* CSS */
.messages { padding: 18px 18px var(--composer-reserve, 116px); }
```

```ts
/* JS */
function syncComposerReserve(): void {
  const composer = document.querySelector<HTMLElement>('.chat-main .composer');
  if (composer === null) return;
  const reserve = composer.offsetHeight + 12 + 28;
  document.documentElement.style.setProperty('--composer-reserve', `${reserve}px`);
}
```

**〔为什么量 `offsetHeight` 而不是自己算〕**
输入框是 grid（工具栏 30 + 输入区 1fr），真实高度受字号、行高、内边距影响，
**手算会和渲染结果漂移**。量一次比算一次可靠。

**〔为什么 + 12 + 28〕**
`+12` = `.composer` 的 `bottom: 12px`；`+28` = 呼吸空间，
不留会让最后一条贴着输入框上沿。

### 三个调用点（缺一个就会失准）

| 时机 | 为什么 |
|---|---|
| `resizeComposer` | 用户打字让输入框变高 |
| `scrollToBottom`（在 `nextTick` 之后） | 切换会话、首屏加载；**比只在 resize 里调可靠** |
| `onMounted` + `nextTick` | 首次进入时还没选中会话，`scrollToBottom` 不一定走 |

## ④ 可执行验收

```text
npx vue-tsc -b   → 0 错误
npx vite build   → 1.13s
渲染验证：.loop/zindex-check.png
```

**渲染验证做了什么**：故意画一条气泡压到输入框位置，
确认**输入框完整盖住气泡**（红框标出被盖的那条）——层级关系正确。

## ⑤ 遗留

- **`syncComposerReserve` 用 `document.querySelector` 直接找 DOM**。
  在一个 Vue 组件里这是"绕过框架"的做法；更正规是 `useTemplateRef` +
  在 `onUpdated` 里量。当前只有一个 `.composer`，可接受，但**列表里若出现
  多个 composer 会取到第一个**。
- **窗口 resize 时不会重算**（只有上面三个调用点）。
  输入框高度受 `window.innerHeight` 影响（`resizeComposer` 里用了），
  所以窗口变小时留白可能偏大——偏大不遮内容，可接受。
- 深色主题仍未做。

## 结果

**PASS**。层级修好（输入框盖气泡而不是反过来）；
顺手补上第 77 轮的留白联动缺口，且调用点在三个时机都覆盖。
