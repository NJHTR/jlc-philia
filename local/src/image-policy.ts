/**
 * 图片加载策略（R6）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.3`
 * ══════════════════════════════════════════════════
 *
 * 三类来源，三套策略：
 *
 *   | 本地附件（sha256）   | **自动加载** —— 内容已在本机，请求不外泄 |
 *   | 站内相对路径          | **自动加载** —— 同源 |
 *   | 外部 URL              | **不自动加载** —— 自动加载 = 向第三方泄露「何时看了什么」|
 *
 * 细节：`data:` 只允许 `data:image/(png|jpeg|gif|webp);base64,`；
 *      `http:` 允许但标注"非加密"；GIF 不自动播放；alt 缺失用 URL 末段。
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么这条规则要独立成纯函数
 * ══════════════════════════════════════════════════
 *
 * 它是**隐私边界**：判断错了，`![](https://tracker/x.png)` 就会在
 * 用户读消息时自动请求，把"谁在什么时候看了什么"泄露给第三方。
 *
 * 这类错误**不会表现为崩溃或明显的功能异常** —— 界面看起来完全正常，
 * 只是悄悄发出了一个请求。所以必须用**负例测试**钉死：
 * 每一个"不该自动加载"的形态都要有对应断言。
 */

/** 图片来源分类。 */
export type ImageSource =
  /** 本会话附件（按 sha256 取）。 */
  | { kind: 'attachment'; sha256: string }
  /** 站内相对路径（同源）。 */
  | { kind: 'same-origin'; path: string }
  /** 外部 URL（不自动加载）。 */
  | { kind: 'external'; url: string; https: boolean; host: string }
  /** `data:` URI（只允许图片 MIME）。 */
  | { kind: 'data'; url: string }
  /** 不认识 / 危险形态。 */
  | { kind: 'rejected'; reason: 'scheme' | 'empty' | 'bad-data' };

/** 合法 sha256：64 位十六进制（大小写都接受，服务端会规范化）。 */
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
/** 只允许这些图片 MIME 的 `data:` URI（§6.3）。 */
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,/i;

/**
 * 判断一张图片该怎么处理。
 *
 * **永不抛错**：任何异常都归到 `rejected`。
 */
export function classifyImage(raw: string): ImageSource {
  const src = raw.trim();
  if (src === '') return { kind: 'rejected', reason: 'empty' };

  // ① data: URI —— 只允许图片 MIME
  if (/^data:/i.test(src)) {
    return DATA_IMAGE_RE.test(src)
      ? { kind: 'data', url: src }
      : { kind: 'rejected', reason: 'bad-data' };
  }

  // ② 裸 sha256（64 位十六进制）→ 本会话附件
  /*
   * 〔为什么要在"相对路径"之前判断〕
   * 64 位哈希没有扩展名、没有斜杠。如果按"无协议 = 相对路径"处理，
   * 它会被当成同源路径 `/a…a` 去请求，结果 404 ——
   * 而它其实是**本会话的附件**，应该走 `?conversationId=` 那个端点。
   *
   * 第一版漏了这条，测试 `附件 alt 缺失用哈希前缀` 挂掉时才发现。
   */
  if (SHA256_RE.test(src)) {
    return { kind: 'attachment', sha256: src.toLowerCase() };
  }

  // ③ 站内相对路径与锚点
  if (/^[#/]/.test(src) || /^\.{1,2}\//.test(src)) {
    return { kind: 'same-origin', path: src };
  }

  // ③ 协议判断
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(src);
  if (schemeMatch === null) {
    // 没有协议 → 相对路径（同源）
    return { kind: 'same-origin', path: src };
  }
  const scheme = (schemeMatch[1] ?? '').toLowerCase();

  // javascript: / vbscript: / file: 等一律拒绝
  if (scheme !== 'http' && scheme !== 'https') {
    return { kind: 'rejected', reason: 'scheme' };
  }

  return {
    kind: 'external',
    url: src,
    https: scheme === 'https',
    host: hostOf(src),
  };
}

/**
 * 判断是否**可以自动加载**。
 *
 * 这是整个 R6 的核心判定 —— 只有"内容已在本机"或"同源"才自动加载。
 */
export function shouldAutoLoad(source: ImageSource): boolean {
  switch (source.kind) {
    case 'attachment':
      return true;
    case 'same-origin':
      return true;
    case 'data':
      return true;
    // ★ 外部一律不自动加载 —— 这里是隐私边界
    case 'external':
      return false;
    case 'rejected':
      return false;
  }
}

/** 从 URL 里取主机名（失败返回空串）。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 占位卡上显示的标签。
 *
 * §6.3：`alt` 缺失时用 URL 的最后一段。
 */
export function imageLabel(alt: string, source: ImageSource): string {
  const trimmed = alt.trim();
  if (trimmed !== '') return trimmed;
  if (source.kind === 'external') return lastSegment(source.url) || source.host;
  if (source.kind === 'same-origin') return lastSegment(source.path);
  if (source.kind === 'attachment') return `附件 ${source.sha256.slice(0, 8)}`;
  if (source.kind === 'data') return '内嵌图片';
  return '图片';
}

function lastSegment(path: string): string {
  const clean = path.split(/[?#]/)[0] ?? '';
  const parts = clean.split('/').filter((p) => p !== '');
  return parts[parts.length - 1] ?? '';
}

/** 外部图片加载失败的原因（§6.3：要给出原因）。 */
export type ImageLoadError = 'http-error' | 'network' | 'cors' | 'too-large' | 'unknown';

export function describeLoadError(e: ImageLoadError): string {
  const table: Record<ImageLoadError, string> = {
    'http-error': '服务器返回错误',
    network: '网络不可达',
    cors: '跨域被拒',
    'too-large': '图片过大',
    unknown: '无法加载',
  };
  return table[e];
}

/**
 * 判断是否需要"点击查看原图"。
 *
 * §6.3：超过 400px 高时折叠。
 */
export const IMAGE_COLLAPSE_HEIGHT = 400;

export function shouldCollapse(height: number): boolean {
  return height > IMAGE_COLLAPSE_HEIGHT;
}

/**
 * 是否是动图（不自动播放，§6.3）。
 *
 * 〔为什么按扩展名判〕拿不到图片元数据时（占位卡阶段）只能靠名字。
 * 真正的播放控制由渲染层的按钮完成。
 */
export function isAnimated(src: string): boolean {
  return /\.gif($|[?#])/i.test(src) || /\.webp($|[?#])/i.test(src);
}
