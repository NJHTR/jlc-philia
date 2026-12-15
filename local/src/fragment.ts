/**
 * 上下文片段：类型化 + 自描述顺序。
 *
 * 〔为什么需要这个模块 —— 与 assemble.ts 的关系〕
 * `assemble.ts` 原来用 `KIND_ORDER.indexOf(seg.kind)` 决定段的先后。
 * 那是**枚举耦合**：加一种新片段必须改 `KIND_ORDER` 常量。
 *
 * 后果：装配器（assemble）必须知道所有片段类型 ——
 * 于是「加一个上下文来源」变成「改核心模块」。
 *
 * 本模块把这个耦合反过来：**片段自带顺序值**。
 * 装配器只看 `order`，不认识任何具体片段。
 *
 * 〔验收标准（A13 的核心价值）〕
 * 加一个新片段，**不需要改 `KIND_ORDER`，也不需要改 `assemble`**。
 * 这条有测试钉住（见 fragment.test.ts）。
 *
 * 〔源码依据〕
 *   codex:codex-rs/core/src/context/contextual_user_message.rs:1
 *     —— 所有片段共用一个 trait（ContextualUserFragment），各自负责渲染。
 *     codex 的 context/ 有 98 个文件，每个是一种片段。
 *
 *   codex:codex-rs/core/src/context/base_instructions.rs:1
 *     —— 指令分层：base / developer / user 三层。
 *     （另有 world_state/managed_developer_instructions.rs 的受管层）
 */

import type { BudgetPriority, Retention, Segment } from './assemble.js';

// ── 片段契约 ──────────────────────────────────────

/**
 * 一个上下文片段。
 *
 * 〔为什么是 interface 而不是 class〕
 * class 会带来继承与 instanceof 的诱惑，而我们只需要「能渲染 + 自描述」。
 * interface 更轻，也更容易在测试里造假的片段。
 *
 * 〔为什么 render 返回 string 而不是结构化的东西〕
 * 装配最终要交给模型，模型只吃文本。
 * 中间做结构化只会多一层转换，而转换本身没有信息增益。
 */
export interface ContextFragment {
  /**
   * 唯一身份（同一次装配内不重复）。
   *
   * 〔为什么需要〕留痕要回答「这条上下文从哪来」（判据 6）。
   * 与 assemble 的 `Segment.id` 一致。
   */
  readonly id: string;

  /**
   * ★ 装配顺序（越小越靠前）。
   *
   * 〔为什么是数字而不是枚举下标〕
   * 枚举下标要求装配器认识枚举 —— 那就是耦合。
   * 数字让片段自己声明位置，装配器只做数值比较。
   *
   * 〔留空隙的意义〕
   * 用 100 / 200 / 300 这样的间距，新片段可以插到 150 而不动别人。
   * 用连续整数会让「插入」变成「重排全部」。
   */
  readonly order: number;

  /** 保留级别（Required 不可驱逐；Optional 按优先级）。 */
  readonly retention: Retention;

  /** 渲染成文本。 */
  render(): string;

  /**
   * 这条片段对应的消息 seq（可选）。
   *
   * 〔为什么不放 render 里〕
   * seq 用于 watermark 过滤，必须在**渲染之前**就知道 ——
   * 不然会先花代价渲染一段最终不进来的内容。
   */
  readonly seq?: number;

  /** 越大越老（用于同优先级内「老的先走」）。 */
  readonly age?: number;
}

// ── 顺序约定 ──────────────────────────────────────

/**
 * 内置片段的顺序槽位。
 *
 * 〔为什么保留这份常量〕
 * 它不是「装配器必须认识的枚举」，而是**一份命名建议** ——
 * 新片段可以直接用数字，也可以借用这里的槽位。
 * 装配器不 import 它（这一点很重要：见 assemble.ts 的新实现）。
 *
 * 间距 100，方便插入。
 */
export const ORDER = {
  /** 指针（最前，几乎不会被稀释）。 */
  pointer: 100,
  /** 身份。 */
  identity: 200,
  /** 摘要。 */
  summary: 300,
  /** 在场（「此刻谁在场」比历史更当下）。 */
  presence: 400,
  /** 触发（为什么这次醒来）。 */
  trigger: 500,
  /** 钩子注入的补充信息（与 trigger 同属反应性内容）。 */
  hookContext: 600,
  /** 最近的对话。 */
  recent: 700,
  /** 被 @ 的内容。 */
  mentioned: 800,
  /** 待处理。 */
  pending: 900,
  /** 工具描述（最后：名字+参数概要够用时先砍它）。 */
  tools: 1000,
} as const;

// ── 渲染结果 ──────────────────────────────────────

/** 把片段转成 assemble 认识的 Segment。 */
export function toSegment(fragment: ContextFragment): Segment {
  return {
    id: fragment.id,
    /*
     * 〔为什么 kind 用 'hook-context' 兜底〕
     * assemble 的 Segment.kind 是有限联合（历史遗留）。
     * 但**排序不再依赖它**（见 assemble.ts 的 compareForAdmission），
     * 所以这里给一个中性值不影响语义。
     *
     * 将来的方向：把 Segment.kind 也去掉，只留 order。
     * 但那是破坏性改动，留待后续。
     */
    kind: kindOf(fragment),
    /* ★ 自描述顺序：装配器只看它，不看 kind（A13） */
    order: fragment.order,
    retention: fragment.retention,
    text: fragment.render(),
    ...(fragment.seq !== undefined ? { seq: fragment.seq } : {}),
    ...(fragment.age !== undefined ? { age: fragment.age } : {}),
  };
}

/**
 * 片段 → assemble 的 kind。
 *
 * 〔为什么需要这个映射，而不是让片段直接给 kind〕
 * kind 是旧字段，新片段不该被迫从旧枚举里选。
 * 用 order 反推一个近似的 kind（只为 UI/调试可读），语义由 order 决定。
 */
function kindOf(fragment: ContextFragment): Segment['kind'] {
  const o = fragment.order;
  if (o < ORDER.identity) return 'pointer';
  if (o < ORDER.summary) return 'identity';
  if (o < ORDER.presence) return 'summary';
  if (o < ORDER.trigger) return 'presence';
  if (o < ORDER.hookContext) return 'trigger';
  if (o < ORDER.recent) return 'hook-context';
  if (o < ORDER.mentioned) return 'recent';
  if (o < ORDER.pending) return 'mentioned';
  if (o < ORDER.tools) return 'pending';
  return 'tools';
}

// ── 常用片段工厂 ──────────────────────────────────

/** 纯文本片段（最常用）。 */
export function textFragment(options: {
  id: string;
  order: number;
  text: string;
  retention?: Retention;
  seq?: number;
  age?: number;
}): ContextFragment {
  const retention = options.retention ?? { kind: 'Optional', priority: 'Commentary' };
  return {
    id: options.id,
    order: options.order,
    retention,
    render: () => options.text,
    ...(options.seq !== undefined ? { seq: options.seq } : {}),
    ...(options.age !== undefined ? { age: options.age } : {}),
  };
}

/**
 * 指令片段（A14 的指令分层）。
 *
 * 〔三层为什么要有不同的 order〕
 * base 最前（它是「你是谁」），developer 次之（「这个部署的规矩」），
 * user 再次（「这个人这次的要求」）。
 *
 * 〔为什么不合并成一个片段〕
 * 合并会丢掉「哪条来自哪一层」的信息 —— 冲突时无法判断谁该覆盖谁。
 *
 * 源码依据：`codex:codex-rs/core/src/context/base_instructions.rs:1`
 */
export type InstructionLayer = 'base' | 'developer' | 'user';

/** 构造一条指令片段。 */
export function instructionFragment(
  layer: InstructionLayer,
  text: string,
  id?: string,
): ContextFragment {
  return textFragment({
    id: id ?? `instruction:${layer}`,
    order: instructionOrder(layer),
    text,
    /* 指令是 Required —— 缺了模型就不知道规矩 */
    retention: { kind: 'Required' },
  });
}

/**
 * 指令层的顺序值。
 *
 * 〔为什么是函数而不是常量表〕
 * 常量表容易写错且看不出相对关系（我第一次写的时候就把 user 写反了）。
 * 函数里能一眼看出 base < developer < identity < user。
 *
 * 〔为什么三层都排在 identity 附近〕
 * 指令是「你是谁 / 这个部署的规矩 / 这个人这次的要求」——
 * 它们与身份同属「最不该被稀释」的内容，所以都靠前。
 */
export function instructionOrder(layer: InstructionLayer): number {
  switch (layer) {
    case 'base':
      return ORDER.identity - 50;
    case 'developer':
      return ORDER.identity - 25;
    case 'user':
      return ORDER.identity + 25;
  }
}

/** 按层级合并多条指令（同一层内部按给定顺序拼接）。 */
export function instructionFragments(
  layers: Partial<Record<InstructionLayer, string>>,
): ContextFragment[] {
  const out: ContextFragment[] = [];
  for (const layer of ['base', 'developer', 'user'] as const) {
    const text = layers[layer];
    if (text === undefined || text.trim() === '') continue;
    out.push(instructionFragment(layer, text));
  }
  return out;
}

// ── 预算优先级（复用 assemble 的枚举）──────────────

/** 便捷：Optional 片段。 */
export function optional(
  priority: BudgetPriority,
  id: string,
  order: number,
  text: string,
): ContextFragment {
  return textFragment({ id, order, text, retention: { kind: 'Optional', priority } });
}

/** 便捷：Required 片段。 */
export function required(id: string, order: number, text: string): ContextFragment {
  return textFragment({ id, order, text, retention: { kind: 'Required' } });
}
