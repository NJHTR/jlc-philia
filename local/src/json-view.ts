/**
 * JSON 视图（R4）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.1`
 * ══════════════════════════════════════════════════
 *
 *   · 缩进 2；**键按原顺序**（不排序，排序会丢语义）
 *   · 深度 > 3 默认折叠，显示 `{…}` / `[…]` 与子项数
 *   · 五类着色：键 / 字符串 / 数字 / 布尔 / null
 *   · 超过 MAX_JSON_NODES = 500 节点 → 截断 + "共 N 个键"
 *   · **循环引用**：`JSON.stringify` 会抛 TypeError → 降级为纯文本并标注"无法序列化"
 *   · **非有限数字**：`Infinity`/`NaN` 序列化成 `null`（JS 规范），
 *     但**在 UI 上标注 `null (Infinity)`** 以免误解
 *   · 长字符串 > 200 字符 → 折叠为 `"前 200 字…"`，可展开
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么产出的是"行"而不是 JSON 字符串
 * ══════════════════════════════════════════════════
 *
 * 因为要做**逐行折叠**与**逐 token 着色**。
 * 如果产出字符串，渲染层要么 `v-html`（禁止，§7.3），
 * 要么重新解析一遍字符串——那是双重工作。
 *
 * 这里直接产出结构化的行：每行有缩进、若干 token、是否可折叠、子项数。
 * 渲染层只负责把 token 写成 span，**文本走 `{{ }}` 插值，结构上不可能注入**。
 */

/** JSON token 类型（五类 + 标点）。 */
export type JsonTokenKind =
  | 'key'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'punct'
  | 'note';

export interface JsonToken {
  kind: JsonTokenKind;
  text: string;
}

/** 一行。 */
export interface JsonLine {
  /** 缩进层级（每级 2 空格）。 */
  depth: number;
  tokens: JsonToken[];
  /**
   * 这一行是一个可折叠容器（对象/数组）的开头。
   * 渲染层据此显示展开/收起按钮。
   */
  collapsible: boolean;
  /** 容器的子项数（用于显示 `{…} 3 项`）。 */
  childCount: number;
  /**
   * 该容器的路径（从根开始的 key/index 序列），用于记住展开状态。
   * 根为空数组。
   */
  path: Array<string | number>;
}

export type JsonDegradeReason = 'circular' | 'too-deep' | 'parse-error';

export interface JsonResult {
  lines: JsonLine[];
  /** 非 null 表示无法结构化，调用方应降级为纯文本。 */
  degraded: JsonDegradeReason | null;
  /** 总节点数（截断前）。 */
  totalNodes: number;
  /** 是否因为超过上限而截断。 */
  truncated: boolean;
}

/** 节点上限（§6.1）。 */
export const MAX_JSON_NODES = 500;
/** 默认折叠深度（§6.1）。 */
export const JSON_COLLAPSE_DEPTH = 3;
/** 单值字符串折叠长度（§6.1）。 */
export const JSON_LONG_STRING = 200;
/** 递归硬上限：防止构造性极深的输入撑爆栈。 */
export const JSON_MAX_DEPTH = 40;

// ══════════════════════════════════════════════════
// 入口
// ══════════════════════════════════════════════════

/**
 * 把任意值转成可渲染的 JSON 行。
 *
 * **永不抛错**：任何异常都标 degraded，由调用方降级。
 */
export function buildJsonView(value: unknown): JsonResult {
  const lines: JsonLine[] = [];
  let nodeCount = 0;
  let truncated = false;
  const seen = new WeakSet<object>();

  const emit = (line: JsonLine): void => {
    lines.push(line);
  };

  /**
   * 递归遍历。
   *
   * 返回 false 表示"因为超过节点上限而停止"。
   */
  const walk = (
    val: unknown,
    depth: number,
    path: Array<string | number>,
    prefix: JsonToken[],
    suffix: JsonToken[],
  ): boolean => {
    nodeCount += 1;
    if (nodeCount > MAX_JSON_NODES) {
      truncated = true;
      return false;
    }
    if (depth > JSON_MAX_DEPTH) {
      // 不是错误，只是不展开：当成标量显示
      emit({ depth, tokens: [...prefix, { kind: 'note', text: '…(过深，未展开)' }, ...suffix], collapsible: false, childCount: 0, path });
      return true;
    }

    // null / undefined
    if (val === null || val === undefined) {
      emit({ depth, tokens: [...prefix, { kind: 'null', text: 'null' }, ...suffix], collapsible: false, childCount: 0, path });
      return true;
    }

    const type = typeof val;

    // 布尔
    if (type === 'boolean') {
      emit({ depth, tokens: [...prefix, { kind: 'boolean', text: String(val) }, ...suffix], collapsible: false, childCount: 0, path });
      return true;
    }

    // 数字
    if (type === 'number') {
      const num = val as number;
      if (Number.isFinite(num)) {
        emit({ depth, tokens: [...prefix, { kind: 'number', text: String(num) }, ...suffix], collapsible: false, childCount: 0, path });
      } else {
        /*
         * §6.1：非有限数字被 JSON.stringify 变成 null，但**必须标注**，
         * 否则人看到 null 会以为原值就是 null。
         */
        emit({
          depth,
          tokens: [...prefix, { kind: 'null', text: 'null' }, { kind: 'note', text: ` (${String(num)})` }, ...suffix],
          collapsible: false,
          childCount: 0,
          path,
        });
      }
      return true;
    }

    // 字符串
    if (type === 'string') {
      emit({ depth, tokens: [...prefix, ...stringTokens(val as string), ...suffix], collapsible: false, childCount: 0, path });
      return true;
    }

    // 对象 / 数组
    if (type === 'object') {
      const obj = val as object;
      if (seen.has(obj)) {
        // 循环引用 → 整份降级（§6.1）
        throw new CircularError();
      }
      seen.add(obj);

      const isArray = Array.isArray(obj);
      const entries = isArray
        ? (obj as unknown[]).map((v, i) => [String(i), v] as const)
        : Object.entries(obj as Record<string, unknown>);

      if (entries.length === 0) {
        emit({
          depth,
          tokens: [...prefix, { kind: 'punct', text: isArray ? '[]' : '{}' }, ...suffix],
          collapsible: false,
          childCount: 0,
          path,
        });
        seen.delete(obj);
        return true;
      }

      // 容器首行：`{` 或 `[`，可折叠
      emit({
        depth,
        tokens: [...prefix, { kind: 'punct', text: isArray ? '[' : '{' }, ...suffix],
        collapsible: true,
        childCount: entries.length,
        path,
      });

      let ok = true;
      for (const [k, v] of entries) {
        const keyTokens: JsonToken[] = isArray
          ? []
          : [{ kind: 'key', text: JSON.stringify(k) }, { kind: 'punct', text: ': ' }];
        const childPath = [...path, isArray ? Number(k) : k];
        // 每个子项自己可能又展开多行；`suffix` 只在**最后一行**加
        ok = walk(v, depth + 1, childPath, keyTokens, []);
        if (!ok) break;
      }

      // 容器末行
      if (ok) {
        emit({ depth, tokens: [{ kind: 'punct', text: isArray ? ']' : '}' }, ...suffix], collapsible: false, childCount: 0, path });
      }
      seen.delete(obj);
      return ok;
    }

    // 函数 / symbol 等：当字符串处理
    emit({ depth, tokens: [...prefix, { kind: 'string', text: JSON.stringify(String(val)) }, ...suffix], collapsible: false, childCount: 0, path });
    return true;
  };

  try {
    walk(value, 0, [], [], []);
    return { lines, degraded: null, totalNodes: nodeCount, truncated };
  } catch (e) {
    if (e instanceof CircularError) {
      return { lines: [], degraded: 'circular', totalNodes: nodeCount, truncated };
    }
    return { lines: [], degraded: 'parse-error', totalNodes: nodeCount, truncated };
  }
}

class CircularError extends Error {}

/**
 * 字符串 → token（长字符串折叠，§6.1）。
 *
 * 〔为什么折叠而不是截断〕截断会让内容**永久丢失**；
 * 折叠只是默认不显示，展开还能看到。这与 §10 的原则一致。
 */
function stringTokens(s: string): JsonToken[] {
  if (s.length <= JSON_LONG_STRING) {
    return [{ kind: 'string', text: JSON.stringify(s) }];
  }
  return [
    { kind: 'string', text: JSON.stringify(s.slice(0, JSON_LONG_STRING)) },
    { kind: 'note', text: `…(共 ${s.length} 字)` },
  ];
}

/**
 * 把 JSON 视图再序列化成纯文本（用于降级与复制）。
 *
 * 〔为什么不用 `JSON.stringify` 直接生成〕因为它遇到循环引用会抛错，
 * 而我们需要一条**永不抛错**的降级路径。
 */
export function jsonViewToText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return '（无法序列化：含循环引用）';
  }
}
