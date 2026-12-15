/**
 * 配置分层：需求层优先于用户偏好，且带来源。
 *
 * 〔为什么需要这个模块 —— 与 config.ts 的关系〕
 * `config.ts` 已有三层（user / project / projectLocal）与 `deepMerge`。
 * 但它只有「用户偏好」这一种性质的层：谁后写谁赢。
 *
 * codex 有**两种性质**的层：
 *   ① 偏好层（user / project）—— 用户可以改
 *   ② 需求层（requirements）—— **管理方强制**，用户改不了
 *
 * 区别不在顺序，在**权力**：需求层不是「优先级更高」，是「用户无权覆盖」。
 *
 * 〔源码依据〕
 *   codex:codex-rs/core/src/config/mod.rs:1
 *     ConfigLayerStack / ConfigLayerSource / ConstrainedWithSource
 *     —— 「带来源的约束值」：不只是「值是什么」，还有「谁约束的」。
 *
 *   codex:codex-rs/config/src/config_requirements.rs:1
 *     需求约束的对象：ApprovalsReviewer / ForcedLoginMethod / SandboxMode /
 *     ToolResultLogConfig / WebSearchMode / PermissionProfile /
 *     ReasoningEffort / AskForApproval / ResidencyRequirement
 *     —— 这些不是「用户想怎样」，是「谁能改什么」。
 *
 *   codex:codex-rs/config/src/requirements_layers/stack.rs:1
 *     合并策略，含四条领域特定语义，其中一条是
 *     「hooks append high-priority event groups first while **failing closed**
 *      on active managed-dir conflicts」。
 */

// ── 层 ────────────────────────────────────────────

/**
 * 层的性质。
 *
 * 〔为什么区分性质而不是只排优先级〕
 * 若只排优先级，用户层写得足够靠后就能覆盖需求层 —— 那「需求」就不是需求了。
 * 性质决定了**能不能被覆盖**，优先级只决定**同样性质内谁赢**。
 */
export type LayerKind = 'default' | 'preference' | 'requirement';

/**
 * 一层配置。
 *
 * 〔为什么带 source〕
 * codex 的 `ConstrainedWithSource` 把「值」与「来源」绑在一起。
 * 没有来源，「为什么这个值是这样」就无法回答 —— 用户会以为是 bug。
 */
export interface ConfigLayer {
  /** 层身份（`user` / `project` / `requirements` / ...）。 */
  name: string;
  kind: LayerKind;
  /** 层的值（嵌套对象）。 */
  value: Readonly<Record<string, unknown>>;
}

/** 一个合并后的值，带上它来自哪一层。 */
export interface TracedValue {
  value: unknown;
  /** 最终决定它的层。 */
  source: string;
  /** 它的性质（需求层的值不能被用户覆盖）。 */
  kind: LayerKind;
  /**
   * 被这一层的需求**否决**的偏好值。
   *
   * 〔为什么要记录否决〕
   * 「我设了 X 但没生效」是最难查的问题。记录被否决的值，
   * 就能回答「你设的 X 被 requirements 否决了」。
   */
  overridden?: { layer: string; value: unknown };
}

// ── 严格校验 ──────────────────────────────────────

/** 一个未知字段。 */
export interface UnknownField {
  /** 点分路径。 */
  path: string;
  /** 它出现在哪一层。 */
  layer: string;
}

/**
 * 已知字段的 schema（扁平点分路径集合）。
 *
 * 〔为什么用路径集合而不是完整 schema〕
 * 严格校验只需要「这个键认不认识」，不需要类型校验 ——
 * 类型校验由各消费方自己做（它们知道自己的类型）。
 *
 * 〔为什么必须显式列出〕
 * 我方 `Config` 原来有 `[key: string]: unknown`（未知键透传）。
 * 那意味着**拼错的键会被静默忽略** —— 用户写了 `sandbox_mode` 而
 * 正确拼写是 `sandboxMode`，行为不符预期但不报错。
 *
 * 严格校验把这个陷阱变成显式错误。
 * 源码依据：`codex:codex-rs/config/src/strict_config.rs:1`
 *   //! Strict config validation built on top of serde's ignored-field tracking.
 */
export const KNOWN_PATHS: ReadonlySet<string> = new Set([
  // agent
  'agent.wakeIntervalSeconds',
  'agent.idleProactive',
  // conversation
  'conversation.visibility',
  // grant
  'grant.defaultMode',
  'grant.defaultExpiryMinutes',
  // project
  'name',
  'remote',
  'defaultGrantMode',
  // 需求层可约束的项（照 codex 的 config_requirements.rs:1）
  'sandboxMode',
  'askForApproval',
  'webSearchMode',
  'reasoningEffort',
  'toolResultLog',
  // hooks（第 2 步留的缺口：钩子配置有来源了）
  'hooks',
]);

/**
 * 找出未知字段。
 *
 * 〔为什么不直接抛错〕
 * 让调用方决定：加载时可以只警告（向前兼容），校验时抛错（CI）。
 * 一个函数两种用法，比两个函数干净。
 */
export function findUnknownFields(
  value: Record<string, unknown>,
  layerName: string,
  prefix = '',
): UnknownField[] {
  const out: UnknownField[] = [];
  for (const [key, v] of Object.entries(value)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(v)) {
      /* 对象继续下钻 —— 但要先确认这个前缀本身是已知的族 */
      const isKnownFamily = KNOWN_PATHS.has(path) || [...KNOWN_PATHS].some((p) => p.startsWith(`${path}.`));
      if (isKnownFamily) {
        out.push(...findUnknownFields(v, layerName, path));
      } else {
        out.push({ path, layer: layerName });
      }
      continue;
    }
    if (!KNOWN_PATHS.has(path)) out.push({ path, layer: layerName });
  }
  return out;
}

/** 严格校验：有未知字段就抛错。 */
export function assertStrict(
  value: Record<string, unknown>,
  layerName: string,
): void {
  const unknown = findUnknownFields(value, layerName);
  if (unknown.length === 0) return;
  const list = unknown.map((u) => `  ${u.path}（来自 ${u.layer}）`).join('\n');
  throw new Error(
    `配置里有未知字段（严格校验）：\n${list}\n` +
    `这通常意味着拼写错误 —— 未知字段不会被静默忽略。`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── hooks 冲突 fail closed ────────────────────────

/** 一条钩子配置（最小形状：够判断冲突）。 */
export interface HookConfigEntry {
  /** 钩子身份。 */
  id: string;
  /** 它定义在哪个受管目录下（可选）。 */
  managedDir?: string;
  /** 它监听的事件。 */
  event?: string;
}

/**
 * 检查多个层的 hooks 之间是否有「受管目录冲突」。
 *
 * 〔为什么要 fail closed 而不是合并〕
 * 源码依据 `codex:codex-rs/config/src/requirements_layers/stack.rs:1`：
 *   「hooks append high-priority event groups first while **failing closed**
 *    on active managed-dir conflicts」
 *
 * 理由：两个不同层的钩子指向同一个受管目录，说明**有人的意图被覆盖了**。
 * 静默合并会让「谁在用这个目录」变成不可追的问题。
 * 所以冲突时直接失败，让人来裁决。
 *
 * @returns 冲突描述；没有冲突返回空数组。
 */
export function findHookConflicts(
  layers: readonly ConfigLayer[],
): string[] {
  const seen = new Map<string, { layer: string; id: string }>();
  const conflicts: string[] = [];

  for (const layer of layers) {
    const hooks = layer.value['hooks'];
    if (!Array.isArray(hooks)) continue;

    for (const raw of hooks) {
      if (!isPlainObject(raw)) continue;
      const managedDir = raw['managedDir'];
      if (typeof managedDir !== 'string' || managedDir === '') continue;
      const id = typeof raw['id'] === 'string' ? raw['id'] : '(无名)';

      const prev = seen.get(managedDir);
      if (prev !== undefined && prev.layer !== layer.name) {
        conflicts.push(
          `受管目录 "${managedDir}" 同时被 ${prev.layer}/${prev.id} 与 ${layer.name}/${id} 占用`,
        );
      } else {
        seen.set(managedDir, { layer: layer.name, id });
      }
    }
  }

  return conflicts;
}

// ── 合并 ──────────────────────────────────────────

/** 合并结果。 */
export interface ResolvedConfig {
  /** 合并后的值。 */
  value: Record<string, unknown>;
  /** 每个叶子值的来源（点分路径 → 溯源）。 */
  traced: Map<string, TracedValue>;
  /** 需求层否决过的偏好值。 */
  overridden: Array<{ path: string; layer: string; value: unknown; by: string }>;
}

/**
 * 按「性质 + 优先级」合并多层。
 *
 * 规则：
 *   ① `default` 层最弱，`preference` 次之，`requirement` 最强；
 *   ② 同性质内，**后面的层覆盖前面的**；
 *   ③ 偏好层**不能覆盖**已经确定的需求层值 —— 覆盖时记录 `overridden`。
 *
 * 〔为什么 ③ 要记录而不是静默〕
 * 用户设了值但没生效，必须能查出来。否则那是最难诊断的问题。
 */
export function resolveLayers(layers: readonly ConfigLayer[]): ResolvedConfig {
  const value: Record<string, unknown> = {};
  const traced = new Map<string, TracedValue>();
  const overridden: ResolvedConfig['overridden'] = [];

  /*
   * ★★★ 不重排，按调用方给的顺序处理。
   *
   * 〔为什么不能先按 kind 排序〕
   * 实测发现：若先按 kind 排（default → preference → requirement），
   * 则 requirement **永远在** preference 之前处理，
   * 「偏好试图覆盖需求」那条分支就永远走不到 —— overridden 永远为空。
   *
   * 〔不排序为什么不影响结果〕
   * 权力判断在 mergeInto 里：需求层的值一旦写入，偏好层就写不进去。
   * 所以最终值不依赖顺序，而 overridden 能如实记录**每一次被拒的尝试**。
   */
  for (const layer of layers) {
    mergeInto(value, layer.value, '', layer, traced, overridden);
  }

  return { value, traced, overridden };
}

function mergeInto(
  target: Record<string, unknown>,
  source: Readonly<Record<string, unknown>>,
  prefix: string,
  layer: ConfigLayer,
  traced: Map<string, TracedValue>,
  overridden: ResolvedConfig['overridden'],
): void {
  for (const [key, v] of Object.entries(source)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;

    if (isPlainObject(v)) {
      const existing = target[key];
      if (!isPlainObject(existing)) target[key] = {};
      mergeInto(target[key] as Record<string, unknown>, v, path, layer, traced, overridden);
      continue;
    }

    const prev = traced.get(path);
    /*
     * ★★★ 权力判断：低权力的层不能覆盖高权力的层。
     *
     * 〔为什么这是本模块的核心〕
     * 若只按顺序覆盖：
     *   · 用户层写得够靠后就能盖掉需求 → 「需求」名不副实
     *   · default 层写得够靠后就能盖掉偏好 → 「默认值」名不副实
     *
     * 〔为什么不用「先按 kind 排序」来解决〕
     * 实测发现：排序会让 requirement 永远先于 preference 处理，
     * 于是「偏好试图覆盖需求」那条分支永远走不到，overridden 永远为空 ——
     * 那就无法回答「我设的值为什么没生效」。
     *
     * 权力表让最终值与顺序无关，同时如实记录**每一次被拒的尝试**。
     */
    const RANK: Record<LayerKind, number> = { default: 0, preference: 1, requirement: 2 };
    if (prev !== undefined && RANK[layer.kind] < RANK[prev.kind]) {
      overridden.push({ path, layer: layer.name, value: v, by: prev.source });
      continue;
    }

    target[key] = v;
    traced.set(path, {
      value: v,
      source: layer.name,
      kind: layer.kind,
      ...(prev !== undefined && prev.kind === 'requirement' && layer.kind === 'requirement'
        ? { overridden: { layer: prev.source, value: prev.value } }
        : {}),
    });
  }
}

/** 取某个路径的溯源。 */
export function tracePath(resolved: ResolvedConfig, dottedPath: string): TracedValue | undefined {
  return resolved.traced.get(dottedPath);
}
