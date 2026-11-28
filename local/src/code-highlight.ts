/**
 * 代码高亮（R2）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md`
 * ══════════════════════════════════════════════════
 *
 *   §6.2 代码块与高亮 —— 白名单 16 语言、非白名单不着色、
 *                        行号只在 >30 行、超长截断、复制未高亮原文
 *   §7.3 渲染方式 —— **产出 token，不产出 HTML 字符串**
 *   §8.4 高亮方案 —— 自写正则，明确标注"无法处理嵌套"是已知限制
 *   §11.2 节点契约 —— 安全层只认节点
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么产出 token 而不是带 `<span>` 的 HTML
 * ══════════════════════════════════════════════════
 *
 * 如果高亮器直接拼 HTML，那么**代码里的 `<script>` 就得靠它自己转义**——
 * 而代码经常包含尖括号（JSX、Rust 泛型、HTML 片段）。
 * 一处漏转义就是 XSS，而"代码"恰恰是最容易带尖括号的内容。
 *
 * 产出 token 后，渲染层用 `{{ }}` 输出每个 token 的文本，
 * **结构上不可能注入**。这与 §7.3 的决策一致。
 *
 * ══════════════════════════════════════════════════
 * ★ 已知限制（§8.4，必须写明白）
 * ══════════════════════════════════════════════════
 *
 * 正则是**线性扫描**，不知道语法嵌套。具体会在这些地方出错：
 *
 *   · 模板字符串里嵌 `${...}`：`${}` 里的内容会被当成字符串的一部分
 *   · 正则字面量 `/foo/`：可能与除号混淆
 *   · JSX / HTML 里的标签：不区分标签名与文本
 *   · Rust 生命周期 `'a`：可能被当成字符字面量
 *
 * **这是设计里认可的取舍**，不是 bug。高亮的目的是"扫一眼能看出结构"，
 * 不是"精确着色"——精确着色要几 MB 的语法表（§8.1 已经否掉 shiki）。
 */

/** 高亮片段的类型（渲染层按它给 span 上色）。 */
export type TokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number';

export interface Token {
  kind: TokenKind;
  text: string;
}

/**
 * 支持的语言白名单（§6.2）。
 *
 * 〔为什么是白名单而不是"支持所有语言"〕见 §6.2：
 * 全语言高亮要几 MB 的词法表。白名单覆盖实测出现的全部语言。
 */
export const SUPPORTED_LANGS: readonly string[] = [
  'ts',
  'js',
  'json',
  'python',
  'rust',
  'go',
  'java',
  'sql',
  'bash',
  'sh',
  'yaml',
  'xml',
  'html',
  'css',
  'vue',
  'md',
];

/**
 * 语言别名 → 规范名。
 *
 * 〔为什么需要〕agent 写 ```` ```typescript ```` 和 ```` ```ts ```` 都很常见，
 * 不认识别名就等于"不支持"，会白白丢着色的机会。
 */
const LANG_ALIAS: Record<string, string> = {
  typescript: 'ts',
  tsx: 'ts',
  javascript: 'js',
  jsx: 'js',
  node: 'js',
  py: 'python',
  python3: 'python',
  rs: 'rust',
  golang: 'go',
  zsh: 'bash',
  shell: 'bash',
  console: 'bash',
  yml: 'yaml',
  svg: 'xml',
  markdown: 'md',
  jsonc: 'json',
};

/**
 * 每种语言的关键字与注释语法。
 *
 * 〔为什么只有关键字/字符串/注释/数字四类〕
 * 这四类已经能让人"扫一眼看出结构"（§6.2 的目标）。
 * 再加类型/函数名/宏等类别，正则复杂度会暴增而收益递减。
 */
interface LangSpec {
  /** 关键字（大小写敏感）。 */
  keywords: readonly string[];
  /** 行注释前缀。 */
  lineComment: readonly string[];
  /** 块注释开闭。 */
  blockComment?: readonly [string, string];
  /** 字符串定界符。 */
  strings: readonly string[];
  /**
   * 是否用 `'` 作字符串定界符。
   *
   * 〔为什么要单独标出来〕Rust 的 `'a` 是生命周期，不是字符字面量；
   * 用单引号会把它当字符串，导致后面全错色。所以 rust 单独关掉。
   */
  singleQuote: boolean;
}

const SPECS: Record<string, LangSpec> = {
  ts: {
    keywords: [
      'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'switch',
      'case', 'break', 'continue', 'class', 'interface', 'type', 'enum', 'extends',
      'implements', 'import', 'export', 'from', 'as', 'new', 'throw', 'try', 'catch',
      'finally', 'async', 'await', 'yield', 'public', 'private', 'protected', 'readonly',
      'static', 'void', 'null', 'undefined', 'true', 'false', 'this', 'super', 'typeof',
      'instanceof', 'in', 'of', 'declare', 'abstract',
    ],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
    strings: ['"', '`'],
    singleQuote: true,
  },
  json: {
    keywords: ['true', 'false', 'null'],
    lineComment: [],
    strings: ['"'],
    singleQuote: false,
  },
  python: {
    keywords: [
      'def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'break', 'continue',
      'import', 'from', 'as', 'with', 'try', 'except', 'finally', 'raise', 'pass', 'lambda',
      'yield', 'None', 'True', 'False', 'and', 'or', 'not', 'in', 'is', 'assert', 'global',
      'nonlocal', 'async', 'await', 'self',
    ],
    lineComment: ['#'],
    strings: ['"', "'"],
    singleQuote: true,
  },
  rust: {
    keywords: [
      'fn', 'let', 'mut', 'pub', 'use', 'mod', 'struct', 'enum', 'impl', 'trait', 'for',
      'while', 'loop', 'if', 'else', 'match', 'return', 'self', 'Self', 'super', 'crate',
      'as', 'where', 'const', 'static', 'unsafe', 'async', 'await', 'move', 'ref', 'dyn',
      'type', 'in', 'true', 'false', 'None', 'Some', 'Ok', 'Err',
    ],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
    strings: ['"'],
    // ★ Rust 的 'a 是生命周期，不能当字符字面量（见上面 LangSpec 的注释）
    singleQuote: false,
  },
  go: {
    keywords: [
      'func', 'var', 'const', 'type', 'struct', 'interface', 'map', 'chan', 'go', 'defer',
      'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'return', 'break',
      'continue', 'package', 'import', 'nil', 'true', 'false', 'select', 'fallthrough',
    ],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
    strings: ['"', '`'],
    singleQuote: true,
  },
  java: {
    keywords: [
      'public', 'private', 'protected', 'class', 'interface', 'enum', 'extends',
      'implements', 'static', 'final', 'void', 'return', 'if', 'else', 'for', 'while',
      'do', 'switch', 'case', 'break', 'continue', 'new', 'throw', 'throws', 'try',
      'catch', 'finally', 'import', 'package', 'this', 'super', 'null', 'true', 'false',
      'abstract', 'synchronized', 'volatile', 'transient', 'record',
    ],
    lineComment: ['//'],
    blockComment: ['/*', '*/'],
    strings: ['"'],
    singleQuote: true,
  },
  sql: {
    keywords: [
      'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
      'CREATE', 'TABLE', 'INDEX', 'ALTER', 'DROP', 'JOIN', 'LEFT', 'RIGHT', 'INNER',
      'OUTER', 'ON', 'GROUP', 'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'AS', 'AND',
      'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN', 'DISTINCT', 'COUNT', 'SUM',
      'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'UNION', 'PRIMARY',
      'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT', 'WITH',
    ],
    lineComment: ['--'],
    blockComment: ['/*', '*/'],
    strings: ["'"],
    singleQuote: false,
  },
  bash: {
    keywords: [
      'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
      'case', 'esac', 'function', 'return', 'exit', 'export', 'local', 'readonly',
      'set', 'unset', 'echo', 'cd', 'source', 'alias', 'shift', 'test',
    ],
    lineComment: ['#'],
    strings: ['"', "'"],
    singleQuote: false,
  },
  yaml: {
    keywords: ['true', 'false', 'null', 'yes', 'no'],
    lineComment: ['#'],
    strings: ['"', "'"],
    singleQuote: false,
  },
  xml: {
    keywords: [],
    lineComment: [],
    blockComment: ['<!--', '-->'],
    strings: ['"', "'"],
    singleQuote: false,
  },
  css: {
    keywords: [],
    lineComment: [],
    blockComment: ['/*', '*/'],
    strings: ['"', "'"],
    singleQuote: false,
  },
  md: {
    keywords: [],
    lineComment: [],
    strings: ['"'],
    singleQuote: false,
  },
};

/**
 * 把语言标记规范化到白名单里；不在白名单返回 null（§6.2：不着色但仍渲染）。
 */
export function normalizeLang(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (lower === '') return null;
  const mapped = LANG_ALIAS[lower] ?? lower;
  return SUPPORTED_LANGS.includes(mapped) ? mapped : null;
}

/**
 * 行数与体积上限（§6.2）。
 *
 * 〔为什么是两个上限〕行数大不等于字多（空行多的文件），
 * 字多也不等于行数大（一行巨长的 JSON）。两个都要挡。
 */
export const MAX_CODE_LINES = 300;
export const MAX_CODE_BYTES = 40 * 1024;
/** 超过这个行数才显示行号（§6.2）。 */
export const LINE_NUMBER_THRESHOLD = 30;

export interface HighlightResult {
  lines: Token[][];
  /** 被截断了多少行（0 表示没截断）。 */
  truncatedLines: number;
  /** 语言是否被识别（false = 不着色）。 */
  langKnown: boolean;
}

/**
 * 高亮一段代码。
 *
 * **永不抛错**：任何异常都退回"整段 plain"。
 */
export function highlight(
  code: string,
  lang: string,
  options: { noTruncate?: boolean } = {},
): HighlightResult {
  const lines = code.split('\n');
  const langKnown = normalizeLang(lang) !== null;

  // 体积/行数截断（§6.2）
  let truncatedLines = 0;
  let clipped = lines;
  if (options.noTruncate !== true && clipped.length > MAX_CODE_LINES) {
    truncatedLines = clipped.length - MAX_CODE_LINES;
    clipped = clipped.slice(0, MAX_CODE_LINES);
  }
  // 再按字节截断（可能再切掉一些行）
  let bytes = 0;
  const byBytes: string[] = [];
  for (const line of clipped) {
    const size = line.length + 1;
    if (options.noTruncate !== true && bytes + size > MAX_CODE_BYTES) {
      truncatedLines += clipped.length - byBytes.length;
      break;
    }
    byBytes.push(line);
    bytes += size;
  }
  const finalLines = byBytes;

  // 不认识的语言：整段 plain（§6.2：仍渲染为等宽代码块，只是不着色）
  if (!langKnown) {
    return {
      lines: finalLines.map((line) => [{ kind: 'plain', text: line }]),
      truncatedLines,
      langKnown: false,
    };
  }

  const spec = SPECS[normalizeLang(lang) ?? ''];
  if (spec === undefined) {
    return {
      lines: finalLines.map((line) => [{ kind: 'plain', text: line }]),
      truncatedLines,
      langKnown: true,
    };
  }

  try {
    return {
      lines: finalLines.map((line) => tokenizeLine(line, spec)),
      truncatedLines,
      langKnown: true,
    };
  } catch {
    // 高亮器自身出错 → 整段 plain，不影响内容可见
    return {
      lines: finalLines.map((line) => [{ kind: 'plain', text: line }]),
      truncatedLines,
      langKnown: true,
    };
  }
}

/**
 * 逐行分词。
 *
 * 〔为什么按行处理〕因为渲染是按行输出的（要显示行号）。
 * 代价是**跨行的块注释与多行字符串无法整体识别** —— 这是已知限制，
 * 已写进文件头注释。
 */
function tokenizeLine(line: string, spec: LangSpec): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let plain = '';

  const flushPlain = (): void => {
    if (plain !== '') {
      tokens.push({ kind: 'plain', text: plain });
      plain = '';
    }
  };

  while (i < line.length) {
    const rest = line.slice(i);

    // 块注释（单行内闭合才处理）
    if (spec.blockComment !== undefined) {
      const [open, close] = spec.blockComment;
      if (rest.startsWith(open)) {
        const closeAt = line.indexOf(close, i + open.length);
        const end = closeAt === -1 ? line.length : closeAt + close.length;
        flushPlain();
        tokens.push({ kind: 'comment', text: line.slice(i, end) });
        i = end;
        continue;
      }
    }

    // 行注释
    const lineComment = spec.lineComment.find((prefix) => rest.startsWith(prefix));
    if (lineComment !== undefined) {
      flushPlain();
      tokens.push({ kind: 'comment', text: line.slice(i) });
      i = line.length;
      continue;
    }

    // 字符串
    const quote = spec.strings.find((q) => rest.startsWith(q));
    const single = spec.singleQuote && rest.startsWith("'");
    if (quote !== undefined || single) {
      const q = quote ?? "'";
      // 找配对（跳过转义）
      let j = i + q.length;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line.startsWith(q, j)) {
          j += q.length;
          break;
        }
        j += 1;
      }
      flushPlain();
      tokens.push({ kind: 'string', text: line.slice(i, Math.min(j, line.length)) });
      i = Math.min(j, line.length);
      continue;
    }

    // 数字
    const numMatch = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    if (numMatch !== null && !/[A-Za-z_]/.test(line[i - 1] ?? '')) {
      flushPlain();
      tokens.push({ kind: 'number', text: numMatch[0] });
      i += numMatch[0].length;
      continue;
    }

    // 标识符 → 可能是关键字
    const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
    if (idMatch !== null) {
      const word = idMatch[0];
      if (spec.keywords.includes(word)) {
        flushPlain();
        tokens.push({ kind: 'keyword', text: word });
      } else {
        plain += word;
      }
      i += word.length;
      continue;
    }

    plain += line[i];
    i += 1;
  }

  flushPlain();
  // 空行也要有一个 token，否则渲染时会丢行
  if (tokens.length === 0) tokens.push({ kind: 'plain', text: '' });
  return tokens;
}
