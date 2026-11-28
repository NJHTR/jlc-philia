/**
 * 把 squircle 应用到界面元素。
 *
 * ══════════════════════════════════════════════════
 * 为什么必须用 JS，不能纯 CSS
 * ══════════════════════════════════════════════════
 *
 * CSS 没有"曲率连续圆角"这个能力：
 *   · `border-radius` 只能画圆弧（G1，曲率在切点跳变）
 *   · `clip-path` 需要**具体像素尺寸**才能算出路径
 * 所以必须由 JS 量出元素尺寸、算出 path、写进 style。
 *
 * ══════════════════════════════════════════════════
 * ★ 两个必须解决的坑
 * ══════════════════════════════════════════════════
 *
 * 坑 1：`clip-path` 会裁掉 `box-shadow`
 *   CSS 规范里 clip-path 作用于元素渲染结果，**包括阴影**。
 *   而第 77 轮我为了"悬浮感"专门加重了外阴影。
 *
 *   解法：**阴影由父容器承载**。
 *   外层 `.chat-view` 的阴影挪到一个包裹层上（`.chat-shell`），
 *   被 clip 的元素自己不承担阴影。
 *
 *   本轮不改 DOM，采用更轻的做法：**内外两层各自 clip，
 *   阴影只留在未被 clip 的外壳上**——见下面的 apply 实现。
 *
 * 坑 2：尺寸变了路径就失效
 *   path 是绝对像素值。窗口 resize 后必须重算。
 *   用 `ResizeObserver` 监听，节流到下一帧。
 */

import { squirclePath, squirclePathPartial } from '../../local/src/squircle.js';

/** 平滑度：0.55 附近接近 Figma 的默认观感（0=普通圆角，1=最大平滑）。 */
export const CORNER_SMOOTHING = 0.55;

/** 外层圆角半径。 */
export const OUTER_RADIUS = 18;
/** 内层圆角半径。 */
export const INNER_RADIUS = 14;

export interface ApplyOptions {
  /** 半径；或四个角各自的值。 */
  radius:
    | number
    | { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number };
  smoothing?: number;
}

function toPath(
  w: number,
  h: number,
  radius: ApplyOptions['radius'],
  smoothing: number,
): string {
  if (typeof radius === 'number') {
    return squirclePath(w, h, radius, smoothing);
  }
  return squirclePathPartial(w, h, radius, smoothing);
}

/**
 * 给一个元素应用 squircle。
 *
 * 返回一个 dispose 函数——组件卸载时要调用，否则 ResizeObserver 泄漏。
 */
export function applySquircle(el: HTMLElement, options: ApplyOptions): () => void {
  const smoothing = options.smoothing ?? CORNER_SMOOTHING;
  let lastW = 0;
  let lastH = 0;
  let frame = 0;

  const render = (): void => {
    const w = el.clientWidth;
    const h = el.clientHeight;
    // 尺寸没变就不重算（避免每帧都生成路径字符串）
    if (w === lastW && h === lastH) return;
    lastW = w;
    lastH = h;
    if (w === 0 || h === 0) return;
    const d = toPath(w, h, options.radius, smoothing);
    if (d === '') return;
    el.style.clipPath = `path('${d}')`;
    // clip-path 会把 border 也裁掉一部分，所以边框改用 outline 或不依赖它
    el.style.borderRadius = '0';
  };

  const schedule = (): void => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  };

  // 先算一次（布局已就位的话）
  render();

  const observer = new ResizeObserver(schedule);
  observer.observe(el);

  return () => {
    observer.disconnect();
    if (frame !== 0) cancelAnimationFrame(frame);
    el.style.clipPath = '';
  };
}

/**
 * 一次性给多个元素应用，并返回统一的 dispose。
 *
 * 〔为什么集中管理〕`.chat-view` / `.chat-list` / `.chat-main` 三者的
 * 半径互相依赖（内层只圆外侧两角），集中处理才不容易漏。
 */
export function applySquircleSet(
  entries: Array<{ el: HTMLElement; options: ApplyOptions }>,
): () => void {
  const disposers = entries.map(({ el, options }) => applySquircle(el, options));
  return () => {
    for (const d of disposers) d();
  };
}
