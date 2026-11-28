/**
 * 附件读取（R5）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.4`
 * ══════════════════════════════════════════════════
 *
 *   端点只返回**本会话**的附件 —— 防止用 `sha256` 猜别人的文件
 *   `Content-Disposition: attachment`（图片除外）—— 防止浏览器把 HTML 当页面执行
 *   `X-Content-Type-Options: nosniff` —— 防止 MIME 嗅探
 *   大小上限 25MB（跨机 §6.3 同值）
 *
 * ══════════════════════════════════════════════════
 * ★ 这个模块的安全要点（为什么值得单独一个文件 + 测试）
 * ══════════════════════════════════════════════════
 *
 * 客户端只给 `sha256`，**不给路径**。
 *
 *   ① `sha256` 必须是 64 位十六进制 —— 否则直接拒绝。
 *      这一条同时挡掉了 `../`、`/etc/passwd`、`%2e%2e` 这些形态：
 *      它们都不是合法哈希。
 *   ② 文件名是 `{sha256}-{name}`，而 `name` 来自**本会话目录里已有的文件名**，
 *      不是客户端给的。所以不存在路径拼接攻击面。
 *   ③ 只 `readdir` 本会话的 `attachment/` 目录，绝不跨会话。
 *
 * **如果只做"字符串拼路径"，攻击者可以传 `../../x` 读到任意文件。**
 * 这里的做法是：**先校验哈希形态，再在目录里按前缀查找** —— 不拼路径。
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { attachmentDir } from './message.js';

/** 附件大小上限（跨机 §6.3 同值）。 */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** 合法 sha256：64 位小写十六进制。 */
const SHA256_RE = /^[0-9a-f]{64}$/;

export type AttachmentLookup =
  | {
      ok: true;
      sha256: string;
      /** 原始文件名（从目录里的实际文件名还原）。 */
      name: string;
      size: number;
      /** 绝对路径（服务端内部用，**不下发给客户端**）。 */
      absPath: string;
    }
  | {
      ok: false;
      reason: 'bad-hash' | 'not-found' | 'too-large';
    };

/**
 * 在本会话的附件目录里按哈希查找一个附件。
 *
 * **不接受路径参数** —— 只接收哈希。
 */
export async function lookupAttachment(
  root: string,
  conversationId: string,
  sha256Raw: string,
): Promise<AttachmentLookup> {
  const sha256 = sha256Raw.trim().toLowerCase();
  // ① 形态校验：同时挡掉路径穿越（`../` 不是 64 位十六进制）
  if (!SHA256_RE.test(sha256)) return { ok: false, reason: 'bad-hash' };

  const dir = attachmentDir(root, conversationId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    // 目录不存在 = 这个会话没有任何附件
    return { ok: false, reason: 'not-found' };
  }

  // ② 按前缀查找：文件名形如 `{sha256}-{name}`
  const match = names.find((n) => n.startsWith(sha256 + '-'));
  if (match === undefined) return { ok: false, reason: 'not-found' };

  const absPath = join(dir, match);
  const info = await stat(absPath).catch(() => null);
  if (info === null || !info.isFile()) return { ok: false, reason: 'not-found' };
  // ③ 大小上限
  if (info.size > MAX_ATTACHMENT_BYTES) return { ok: false, reason: 'too-large' };

  return {
    ok: true,
    sha256,
    // 文件名去掉 `{sha256}-` 前缀
    name: match.slice(sha256.length + 1),
    size: info.size,
    absPath,
  };
}

/** 读附件内容（已通过 `lookupAttachment` 校验的路径）。 */
export async function readAttachment(absPath: string): Promise<Buffer> {
  return readFile(absPath);
}

/**
 * 按扩展名猜 MIME。
 *
 * 〔为什么不信任客户端给的 MIME〕因为 `Content-Type` 决定浏览器怎么处理响应。
 * 如果客户端能把 HTML 标成 `image/png`，我们就可能让它以页面方式执行。
 * 这里**只按扩展名白名单**判断，认不出就用 `application/octet-stream`。
 */
export function guessMime(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const table: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    txt: 'text/plain; charset=utf-8',
    md: 'text/plain; charset=utf-8',
    json: 'application/json; charset=utf-8',
    csv: 'text/plain; charset=utf-8',
    pdf: 'application/pdf',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    mp4: 'video/mp4',
    webm: 'video/webm',
  };
  return table[ext] ?? 'application/octet-stream';
}

/**
 * 是否可以在浏览器里**内联显示**。
 *
 * 〔为什么这个判断要独立出来〕
 * 只有图片/音视频才允许 `inline`；文本类即使可以显示，也用 `attachment`
 * 让浏览器下载而不是渲染 —— 因为**文本文件里可能有 HTML**。
 *
 * 〔为什么 SVG 不算内联〕SVG 可以内嵌 `<script>`。
 * 直接内联渲染等于让一个附件变成可执行页面。**一律按下载处理。**
 */
export function inlineDisposition(mime: string): boolean {
  if (mime.startsWith('image/svg')) return false; // SVG 可能是可执行页面
  return (
    mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/')
  );
}

/**
 * 组装响应头。
 *
 * 四条安全头都在这里，**集中在一处**，便于审计（§11.2「安全层只认节点」的同一思路）。
 */
export function attachmentHeaders(mime: string, name: string, size: number): Record<string, string> {
  const inline = inlineDisposition(mime);
  const safeName = name.replace(/["\\\r\n]/g, '_');
  return {
    'Content-Type': mime,
    'Content-Length': String(size),
    // 防止 MIME 嗅探：浏览器必须相信我们给的 Content-Type
    'X-Content-Type-Options': 'nosniff',
    // 图片/音视频内联，其余强制下载
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`,
    // 附件是内容寻址的，内容永不变 → 可以强缓存
    'Cache-Control': 'private, max-age=31536000, immutable',
  };
}
