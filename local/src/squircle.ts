/**
 * Squircle 路径生成（Figma corner smoothing 算法）。
 *
 * 算法来源：`phamfoo/figma-squircle` 的 `src/draw.ts`，
 * 该文件注释指回 Figma 官方博客《Desperately seeking squircles》与 MartinRGB 的实现。
 *
 * ══════════════════════════════════════════════════
 * 为什么不引 npm 包
 * ══════════════════════════════════════════════════
 *
 * 整个算法只有约 30 行数学。引包要处理：
 *   · 依赖的 React / styled-components 变体
 *   · 它自己的 `clip-path` 封装（我们用不到那么多）
 *   · 版本演进
 *
 * 直接内联，可控且可测。sanalabs/corner-smoothing 也只是这层的薄封装。
 *
 * ══════════════════════════════════════════════════
 * 参数语义（来自源码注释）
 * ══════════════════════════════════════════════════
 *
 *   cornerRadius    R   圆角半径（等价于 border-radius）
 *   cornerSmoothing s   0~1
 *                       s=0 → 圆弧占 90°，就是普通 border-radius（精确退化）
 *                       s=1 → 圆弧占 0°，整个角由两段贝塞尔构成
 *
 * 〔为什么 s 越大圆弧越小〕`arcMeasure = 90*(1-s)`。
 * 曲率连续不是"换一种曲线"，而是**把圆弧削短、用贝塞尔把曲率从 0 平滑补上**。
 */

export interface CornerPathParams {
  /** 第一段贝塞尔的控制点间距（沿边）。 */
  a: number;
  /** 第二段贝塞尔的控制点间距。 */
  b: number;
  /** 圆弧前的过渡量（沿水平）。 */
  c: number;
  /** 圆弧前的过渡量（沿垂直）。 */
  d: number;
  /** 这个角在两条边上各占的长度。 */
  p: number;
  /** 圆弧段的弦长。 */
  arcLength: number;
  /** 实际使用的半径（可能被预算削减）。 */
  radius: number;
}

/**
 * 算一个角的路径参数。
 *
 * 〔budget 是什么〕这个角在任一条边上最多能占多少像素——
 * 相邻两个角的 `p` 之和不能超过边长，否则会互相吃掉。
 * 依据 `distribute.ts`：按 `radius / (radius + adjacentRadius) * sideLength` 分配。
 */
export function cornerPathParams(
  cornerRadius: number,
  cornerSmoothing: number,
  budget: number,
): CornerPathParams {
  const s = Math.min(1, Math.max(0, cornerSmoothing));
  let p = (1 + s) * cornerRadius;

  const arcMeasure = 90 * (1 - s);
  // sin(arcMeasure/2) * R * √2 —— 圆弧的弦长
  const arcLength = Math.sin(((arcMeasure * Math.PI) / 180) / 2) * cornerRadius * Math.SQRT2;

  const angleAlpha = (90 - arcMeasure) / 2;
  const p3ToP4 = cornerRadius * Math.tan(((angleAlpha * Math.PI) / 180) / 2);

  const angleBeta = (45 * s * Math.PI) / 180;
  const c = p3ToP4 * Math.cos(angleBeta);
  const d = c * Math.tan(angleBeta);

  let b = (p - arcLength - c - d) / 3;
  let a = 2 * b;
  let radius = cornerRadius;

  // 空间不够时按比例收缩（对应 preserveSmoothing 分支）
  if (p > budget) {
    const p1ToP3Max = budget - d - arcLength - c;
    const minA = Math.max(0, p1ToP3Max) / 6;
    b = Math.max(0, Math.min(b, p1ToP3Max - minA));
    a = Math.max(0, p1ToP3Max - b);
    p = Math.min(p, budget);
    radius = Math.min(radius, budget);
  }

  return { a, b, c, d, p, arcLength, radius };
}

/** 数值格式化：保留 3 位，去掉多余的 0（路径字符串更短）。 */
function n(v: number): string {
  return String(Number(v.toFixed(3)));
}

/**
 * 生成一个尺寸为 `w × h` 的 squircle 路径（SVG path 语法，可用于 `clip-path: path()`）。
 *
 * 〔为什么四个角各算一次〕不同角可以有不同半径（我们的内层只圆外侧两个角）。
 * 传 `radius = 0` 的角会退化成直角。
 */
export function squirclePath(
  w: number,
  h: number,
  radius: number,
  smoothing = 0.55,
): string {
  if (w <= 0 || h <= 0) return '';
  // 预算：一个角最多占短边的一半
  const budget = Math.min(w, h) / 2;
  const pr = cornerPathParams(radius, smoothing, budget);
  const { a, b, c, d, p, arcLength, radius: R } = pr;

  if (R <= 0 || p <= 0) {
    return `M 0 0 H ${n(w)} V ${n(h)} H 0 Z`;
  }

  // 右上：从 (w-p, 0) 起
  const tr =
    `c ${n(a)} 0 ${n(a + b)} 0 ${n(a + b + c)} ${n(d)} ` +
    `a ${n(R)} ${n(R)} 0 0 1 ${n(arcLength)} ${n(arcLength)} ` +
    `c ${n(d)} ${n(-c)} ${n(d)} ${n(-(b + c))} ${n(d)} ${n(-(a + b + c))}`;

  // 右下：从 (w, h-p) 起
  const br =
    `c 0 ${n(a)} 0 ${n(a + b)} ${n(-d)} ${n(a + b + c)} ` +
    `a ${n(R)} ${n(R)} 0 0 1 ${n(-arcLength)} ${n(arcLength)} ` +
    `c ${n(-c)} ${n(d)} ${n(-(b + c))} ${n(d)} ${n(-(a + b + c))} ${n(d)}`;

  // 左下：从 (p, h) 起
  const bl =
    `c ${n(-a)} 0 ${n(-(a + b))} 0 ${n(-(a + b + c))} ${n(-d)} ` +
    `a ${n(R)} ${n(R)} 0 0 1 ${n(-arcLength)} ${n(-arcLength)} ` +
    `c ${n(-d)} ${n(-c)} ${n(-d)} ${n(-(b + c))} ${n(-d)} ${n(-(a + b + c))}`;

  // 左上：从 (0, p) 起
  const tl =
    `c 0 ${n(-a)} 0 ${n(-(a + b))} ${n(d)} ${n(-(a + b + c))} ` +
    `a ${n(R)} ${n(R)} 0 0 1 ${n(arcLength)} ${n(-arcLength)} ` +
    `c ${n(c)} ${n(-d)} ${n(b + c)} ${n(-d)} ${n(a + b + c)} ${n(-d)}`;

  return `M ${n(w - p)} 0 ${tr} L ${n(w)} ${n(h - p)} ${br} L ${n(p)} ${n(h)} ${bl} L 0 ${n(p)} ${tl} Z`;
}

/**
 * 生成"只圆某几个角"的路径。
 *
 * 〔为什么需要〕`.chat-list` 只圆左侧两个角、`.chat-main` 只圆右侧两个角
 * （它们拼成一条完整的圆角条）。全圆会让两块在中间露出缝隙。
 *
 * 做法：不圆的角用 `radius = 0` 走直角分支。
 */
export function squirclePathPartial(
  w: number,
  h: number,
  radii: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number },
  smoothing = 0.55,
): string {
  if (w <= 0 || h <= 0) return '';
  const budget = Math.min(w, h) / 2;
  const pm = (r: number) => cornerPathParams(r, smoothing, budget);

  const tl = pm(radii.topLeft);
  const tr = pm(radii.topRight);
  const br = pm(radii.bottomRight);
  const bl = pm(radii.bottomLeft);

  /**
   * 逐段拼接。
   *
   * 〔为什么用 `L` 而不是 `H`/`V`〕因为四个角的 `p` 可能不同，
   * 边的起止点要各自算，用相对/绝对混合更容易写对。
   */
  const seg = (pr: CornerPathParams, kind: 'tr' | 'br' | 'bl' | 'tl'): string => {
    const { a, b, c, d, p, arcLength, radius: R } = pr;
    if (R <= 0 || p <= 0) return '';  // 直角：不产生路径段
    switch (kind) {
      case 'tr':
        return (
          `c ${n(a)} 0 ${n(a + b)} 0 ${n(a + b + c)} ${n(d)} ` +
          `a ${n(R)} ${n(R)} 0 0 1 ${n(arcLength)} ${n(arcLength)} ` +
          `c ${n(d)} ${n(-c)} ${n(d)} ${n(-(b + c))} ${n(d)} ${n(-(a + b + c))}`
        );
      case 'br':
        return (
          `c 0 ${n(a)} 0 ${n(a + b)} ${n(-d)} ${n(a + b + c)} ` +
          `a ${n(R)} ${n(R)} 0 0 1 ${n(-arcLength)} ${n(arcLength)} ` +
          `c ${n(-c)} ${n(d)} ${n(-(b + c))} ${n(d)} ${n(-(a + b + c))} ${n(d)}`
        );
      case 'bl':
        return (
          `c ${n(-a)} 0 ${n(-(a + b))} 0 ${n(-(a + b + c))} ${n(-d)} ` +
          `a ${n(R)} ${n(R)} 0 0 1 ${n(-arcLength)} ${n(-arcLength)} ` +
          `c ${n(-d)} ${n(-c)} ${n(-d)} ${n(-(b + c))} ${n(-d)} ${n(-(a + b + c))}`
        );
      case 'tl':
        return (
          `c 0 ${n(-a)} 0 ${n(-(a + b))} ${n(d)} ${n(-(a + b + c))} ` +
          `a ${n(R)} ${n(R)} 0 0 1 ${n(arcLength)} ${n(-arcLength)} ` +
          `c ${n(c)} ${n(-d)} ${n(b + c)} ${n(-d)} ${n(a + b + c)} ${n(-d)}`
        );
    }
  };

  const parts: string[] = [];
  parts.push(`M ${n(tr.p)} 0`);
  const trSeg = seg(tr, 'tr');
  if (trSeg) parts.push(trSeg);
  parts.push(`L ${n(w)} ${n(h - br.p)}`);
  const brSeg = seg(br, 'br');
  if (brSeg) parts.push(brSeg);
  parts.push(`L ${n(w - bl.p)} ${n(h)}`);
  const blSeg = seg(bl, 'bl');
  if (blSeg) parts.push(blSeg);
  parts.push(`L 0 ${n(tl.p)}`);
  const tlSeg = seg(tl, 'tl');
  if (tlSeg) parts.push(tlSeg);
  parts.push('Z');
  return parts.join(' ');
}
