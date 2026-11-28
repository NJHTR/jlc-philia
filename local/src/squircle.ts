/**
 * Squircle 路径生成（Figma corner smoothing 算法）。
 *
 * 算法来源：`phamfoo/figma-squircle` 的 `src/draw.ts`，
 * 该文件注释指回 Figma 官方博客《Desperately seeking squircles》与 MartinRGB 的实现。
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么用**绝对坐标**而不是相对命令
 * ══════════════════════════════════════════════════
 *
 * 第一版我照抄了源码里的相对命令（`c a 0 a+b 0 a+b+c d` 之类），
 * 结果路径自交，界面上裁出一个**交叉的 X 形**。
 *
 * 复算发现：右上角三段的总位移是 `(27.90, -6.97)`，
 * 而期望是 `(p, p) = (27.90, 27.90)` —— **y 的符号反了**。
 *
 * 〔为什么会反〕源码里的 `drawTopRightPath` 是针对某个特定绘制方向写的
 * （它的第二段用 `-(a+b+c)`），照搬到"从左上开始顺时针"的顺序里就不成立。
 * 相对命令的每个符号都依赖当前点和方向，**转录时极易出错，而且错了不会报错**，
 * 只会画出形状不对的框。
 *
 * 所以这里改成：**先在规范坐标系算出关键点坐标，再旋转平移到四个角**。
 * 绝对坐标下符号错误无处藏身，而且可以直接断言"每个点都在 [0,w]×[0,h] 内"。
 *
 * ══════════════════════════════════════════════════
 * 几何推导（注释里已验算）
 * ══════════════════════════════════════════════════
 *
 * 规范坐标系：角从 (0,0) 出发，沿 +x 进入、沿 +y 离开，终止于 (p,p)。
 *
 *   起点 (0,0)
 *   → 三次贝塞尔，控制点 (a,0),(a+b,0)，终点 (a+b+c, d)
 *   → 圆弧，半径 R，圆心 (p-R, R)
 *   → 三次贝塞尔，终点 (p,p)
 *
 * 第二段是**第一段关于对角线 (x+y=p) 的镜像取反**（反向遍历）。
 * 镜像公式 (x,y) → (p−y, p−x)，因此它的相对位移是 `(d, a+b+c)`（正号）。
 *
 * 验算（R=18, s=0.55）：a=9.23 b=4.62 c=3.59 d=1.65 p=27.9 arcLen=8.81
 *   弧终点 = (17.44+8.81, 1.65+8.81) = (26.25, 10.46)
 *   角终点 = (27.9, 27.9) → 第二段位移 (1.65, 17.44) = (d, a+b+c) ✓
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
 * 〔budget 是什么〕这个角在边上最多能占多少像素——
 * 相邻两个角的 `p` 之和不能超过边长，否则会互相吃掉。
 */
export function cornerPathParams(
  cornerRadius: number,
  cornerSmoothing: number,
  budget: number,
): CornerPathParams {
  const s = Math.min(1, Math.max(0, cornerSmoothing));
  let p = (1 + s) * cornerRadius;

  const arcMeasure = 90 * (1 - s);
  const arcLength = Math.sin(((arcMeasure * Math.PI) / 180) / 2) * cornerRadius * Math.SQRT2;

  const angleAlpha = (90 - arcMeasure) / 2;
  const p3ToP4 = cornerRadius * Math.tan(((angleAlpha * Math.PI) / 180) / 2);

  const angleBeta = (45 * s * Math.PI) / 180;
  const c = p3ToP4 * Math.cos(angleBeta);
  const d = c * Math.tan(angleBeta);

  let b = (p - arcLength - c - d) / 3;
  let a = 2 * b;
  let radius = cornerRadius;

  // 空间不够时按比例收缩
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

type Vec = readonly [number, number];

/** 格式化数字：3 位小数，去掉多余的 0。 */
function n(v: number): string {
  return String(Number(v.toFixed(3)));
}

/**
 * 一个角在规范坐标系里的关键点（全部绝对坐标，原点=角的起点）。
 */
interface CornerGeometry {
  bezier1: [Vec, Vec, Vec];
  arcEnd: Vec;
  bezier2: [Vec, Vec, Vec];
  end: Vec;
  p: number;
  radius: number;
}

const ZERO_GEOMETRY: CornerGeometry = {
  bezier1: [
    [0, 0],
    [0, 0],
    [0, 0],
  ],
  arcEnd: [0, 0],
  bezier2: [
    [0, 0],
    [0, 0],
    [0, 0],
  ],
  end: [0, 0],
  p: 0,
  radius: 0,
};

function cornerGeometry(R: number, smoothing: number, budget: number): CornerGeometry {
  const { a, b, c, d, p, arcLength, radius } = cornerPathParams(R, smoothing, budget);
  if (radius <= 0 || p <= 0) return ZERO_GEOMETRY;

  const b1End: Vec = [a + b + c, d];
  const arcEnd: Vec = [a + b + c + arcLength, d + arcLength];

  return {
    bezier1: [
      [a, 0],
      [a + b, 0],
      b1End,
    ],
    arcEnd,
    // 第二段 = 第一段镜像取反；终点 (p,p)
    bezier2: [
      [p, p - (a + b)],
      [p, p - a],
      [p, p],
    ],
    end: [p, p],
    p,
    radius,
  };
}

/** 顺时针旋转 k×90°（y 轴向下，所以这是视觉上的顺时针）。 */
function rotate(v: Vec, quarterTurns: number): Vec {
  const [x, y] = v;
  switch (((quarterTurns % 4) + 4) % 4) {
    case 0:
      return [x, y];
    case 1:
      return [-y, x];
    case 2:
      return [-x, -y];
    default:
      return [y, -x];
  }
}

/**
 * 生成 squircle 路径（可用于 `clip-path: path(...)`）。
 *
 * 四个角半径相同；"只圆某几个角"用 `squirclePathPartial`。
 */
export function squirclePath(w: number, h: number, radius: number, smoothing = 0.55): string {
  return squirclePathPartial(
    w,
    h,
    { topLeft: radius, topRight: radius, bottomRight: radius, bottomLeft: radius },
    smoothing,
  );
}

/**
 * 生成"只圆指定角"的 squircle 路径。
 *
 * 〔为什么需要〕`.chat-list` 只圆左侧两角、`.chat-main` 只圆右侧两角——
 * 它们拼成一条完整的内层圆角矩形，全圆会在接缝处露出多余的弧。
 *
 * 〔顺序〕视觉顺时针：右上 → 右下 → 左下 → 左上。
 * 每个角按自己的 `p` 内缩；`p=0` 的角起点正好在顶点上，不产生弧。
 */
export function squirclePathPartial(
  w: number,
  h: number,
  radii: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number },
  smoothing = 0.55,
): string {
  if (w <= 0 || h <= 0) return '';
  const budget = Math.min(w, h) / 2;

  const tr = cornerGeometry(radii.topRight, smoothing, budget);
  const br = cornerGeometry(radii.bottomRight, smoothing, budget);
  const bl = cornerGeometry(radii.bottomLeft, smoothing, budget);
  const tl = cornerGeometry(radii.topLeft, smoothing, budget);

  const out: string[] = [`M ${n(w - tr.p)} 0`];

  const emit = (g: CornerGeometry, turn: number, origin: Vec): void => {
    if (g.radius <= 0 || g.p <= 0) return;
    const tx = (v: Vec): Vec => {
      const r = rotate(v, turn);
      return [origin[0] + r[0], origin[1] + r[1]];
    };
    const [c1, c2, e1] = g.bezier1;
    const p1 = tx(c1);
    const p2 = tx(c2);
    const p3 = tx(e1);
    out.push(`C ${n(p1[0])} ${n(p1[1])} ${n(p2[0])} ${n(p2[1])} ${n(p3[0])} ${n(p3[1])}`);

    const ae = tx(g.arcEnd);
    out.push(`A ${n(g.radius)} ${n(g.radius)} 0 0 1 ${n(ae[0])} ${n(ae[1])}`);

    const [q1, q2, q3] = g.bezier2;
    const r1 = tx(q1);
    const r2 = tx(q2);
    const r3 = tx(q3);
    out.push(`C ${n(r1[0])} ${n(r1[1])} ${n(r2[0])} ${n(r2[1])} ${n(r3[0])} ${n(r3[1])}`);
  };

  /**
   * 四个角的起点（视觉顺时针）。
   *
   * 〔为什么左上角起点是 (0, tl.p) 而不是 (0, h − tl.p)〕
   * 第一版我写成了 `h - tl.p`，于是：
   *   · `L 0 (h-p)` 之后又用同一点当起点 → **L 是零长度**
   *   · 左上角的终点被算到 `(p, h - p)` 而不是 `(p, 0)` → 路径自交
   *
   * 正确的顺序是自下而上回到起点：
   *   右边 (h − br.p) → 右下 → 下边 → 左下 → **左边向上到 (0, tl.p)** → 左上 → 上边回到 (w − tr.p, 0)
   *
   * 也就是说：左下角结束时已经到达 `(0, h − bl.p)`，
   * 左边只走到 `(0, tl.p)`（y 变小），再画左上角收回到 `(p, 0)`。
   * `L` 的终点必须**等于该角的起点**，否则会多出一段错误的直线。
   */
  emit(tr, 0, [w - tr.p, 0]);
  // 右边：向下
  out.push(`L ${n(w)} ${n(h - br.p)}`);
  emit(br, 1, [w, h - br.p]);
  // 下边：向左
  out.push(`L ${n(bl.p)} ${n(h)}`);
  emit(bl, 2, [bl.p, h]);
  // 左边：向上到左上角的起点
  out.push(`L 0 ${n(tl.p)}`);
  emit(tl, 3, [0, tl.p]);
  out.push('Z');

  return out.join(' ');
}
