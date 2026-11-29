/**
 * 环境变量策略（§17 第 5 步，设计 §11）。
 *
 * ══════════════════════════════════════════════════
 * 威胁不是假想
 * ══════════════════════════════════════════════════
 *
 * ```text
 * agent 跑 `env` 或 `node -e "console.log(process.env)"`
 *   → 打印 ANTHROPIC_AUTH_TOKEN / DEEPSEEK_API_KEY
 *   → 然后 speak 把它发到会话里
 * ```
 *
 * **本机 `~/.claude/settings.json` 里就有明文 ANTHROPIC_AUTH_TOKEN**。
 * 任何 agent 跑 `env` 都能拿到 —— 这不是理论风险。
 *
 * ══════════════════════════════════════════════════
 * 设计要点
 * ══════════════════════════════════════════════════
 *
 * ① **白名单 (core) 而非黑名单**
 *    黑名单永远漏（新工具不断加新变量）。白名单只需要覆盖"跑起来必需的"。
 *
 * ② **exclude 在 inherit 之后应用**
 *    这样即使某个变量被放进了 core 白名单，也能被排除规则拦下。
 *    顺序反了会导致"白名单里的密钥漏出去"。
 *
 * ③ **必须有 exclude 兜底**
 *    因为 `inherit: 'all'` 场景下白名单不起作用，只能靠 exclude。
 *
 * ══════════════════════════════════════════════════
 * 一个反直觉的取舍
 * ══════════════════════════════════════════════════
 *
 * `PATH` 必须保留，但 `PATH` 本身是信息泄漏（暴露目录结构）。
 *
 * | 不保留 PATH        | 保留               |
 * |--------------------|--------------------|
 * | 命令全跑不起来      | 泄漏目录结构        |
 *
 * **选保留**：没有 PATH 就没有 run_command。
 * 缓解：工作区只能是我们注册过的，路径本身不算秘密。
 */

// ── 策略 ────────────────────────────────────────────

/** 继承模式。 */
export type Inherit = 'core' | 'all' | 'none';

export interface EnvPolicy {
  /**
   * `core`：只保留白名单；`all`：全继承（不安全，需显式）；
   * `none`：全清（只有 `set` 里的）。
   */
  inherit: Inherit;
  /** 显式设置的变量（总会被加上，且不受 exclude 影响）。 */
  set: Readonly<Record<string, string>>;
  /** 正则；命中即排除。**在 inherit 之后应用**。 */
  exclude: readonly string[];
  /** 若非空，只有命中才保留（在 exclude 之后应用）。 */
  includeOnly?: readonly string[];
}

// ── ★ 默认值 ────────────────────────────────────────

/**
 * core 模式下保留的变量。
 *
 * 〔为什么每条要保留〕
 * · SYSTEMROOT/WINDIR/COMSPEC/PATHEXT  缺了命令跑不起来（§7.1 的崩溃码教训）
 * · PATH                              没有它就找不到 exe
 * · TEMP/TMP/TMPDIR                    很多工具要写临时文件
 * · USERPROFILE/APPDATA/LOCALAPPDATA   工具会读配置目录
 * · LANG/LC_ALL                        影响输出编码
 * · NUMBER_OF_PROCESSORS               构建工具据此并行
 * · NODE_PATH/NPM_CONFIG_PREFIX        node/npm 的各种诡异问题
 */
export const CORE_ENV_KEEP: readonly string[] = [
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PATH',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'NUMBER_OF_PROCESSORS',
  'LANG',
  'LC_ALL',
  'PROCESSOR_ARCHITECTURE',
  'NODE_PATH',
  'NPM_CONFIG_PREFIX',
];

/**
 * ★ 默认排除规则。
 *
 * 〔为什么这些 MUST 被排除〕
 * · key/token/secret/password/credential/auth/private/session
 *   这八类是凭证的常见命名。本机实际存在 ANTHROPIC_AUTH_TOKEN、
 *   DEEPSEEK_API_KEY 等 —— 一条 `env` 就会全部打印出来。
 * · AWS_/AZURE_/GCP_/GITHUB_/GITLAB_ 前缀
 *   云厂商与代码托管的凭证都有固定前缀，整族排除比逐条列举可靠。
 */
export const DEFAULT_ENV_EXCLUDE: readonly string[] = [
  'key',
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'auth',
  'private',
  'session',
  '^AWS_',
  '^AZURE_',
  '^GCP_',
  '^GITHUB_',
  '^GITLAB_',
];

/** 断电安全的默认策略：core + 默认排除。 */
export const DEFAULT_ENV_POLICY: EnvPolicy = {
  inherit: 'core',
  set: {},
  exclude: DEFAULT_ENV_EXCLUDE,
};

// ── 匹配 ────────────────────────────────────────────

/**
 * 预编译正则。
 *
 * 〔为什么要编译而不是每次 `new RegExp`〕一条命令可能带几百个环境变量，
 * 每次新建正则会让 `confine` 变慢。这里编译一次复用。
 *
 * 〔非法正则怎么办〕**抛错**而不是静默跳过。
 * 静默跳过意味着"排除规则写错了但没人发现" —— 那是安全漏洞的温床。
 */
export function compilePatterns(patterns: readonly string[]): readonly RegExp[] {
  return patterns.map((p) => {
    try {
      /*
       * 〔为什么统一加 i〕见文档 §11.3 的修正说明：
       * JS 不支持 PCRE 的 (?i) 内联标志，所以规则里不写标志，
       * 在这里统一加。
       *
       * 〔为什么是 i 而不是保持大小写敏感〕
       * 环境变量名在 Windows 上不区分大小写；凭证变量的实际写法
       * （AWS_KEY / aws_key / Aws_Key）都可能出现。
       * **统一不区分大小写是安全方向的选择** —— 宁可多排除，不可漏排除。
       */
      return new RegExp(p, 'i');
    } catch (e) {
      throw new Error(
        `环境变量排除规则不是合法正则：${p}（${e instanceof Error ? e.message : String(e)}）`,
      );
    }
  });
}

/** 是否命中任一规则。 */
export function matchesEnvPattern(name: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(name));
}

// ── ★★ 裁剪 ─────────────────────────────────────────

export interface BuildEnvResult {
  env: Record<string, string>;
  /** 被排除的变量名（不含值 —— 日志里不能出现值）。 */
  excluded: readonly string[];
  /** 被保留的变量名数量。 */
  keptCount: number;
}

/**
 * 按策略裁剪环境变量。
 *
 * 〔顺序不能变〕
 *   1 inherit（按模式挑初选）
 *   2 exclude（在初选之上排除）
 *   3 includeOnly（再收一层，若有）
 *   4 set（显式设置，**不受前面任何过滤影响**）
 *
 * 〔为什么 set 放在最后且不受过滤〕
 * `set` 是调用方**明确要求**注入的值。如果它也被 exclude 拦掉，
 * 那"我想给命令一个 NODE_OPTIONS"会因为名字里有 'key' 之类被误杀。
 * 显式 > 隐式。
 */
export function buildEnv(
  parent: Readonly<Record<string, string | undefined>>,
  policy: EnvPolicy,
): BuildEnvResult {
  const excludeRes = compilePatterns(policy.exclude);
  const includeRes =
    policy.includeOnly !== undefined && policy.includeOnly.length > 0
      ? compilePatterns(policy.includeOnly)
      : null;

  const chosen: Record<string, string> = {};
  const excluded: string[] = [];

  // ── 1 inherit
  if (policy.inherit !== 'none') {
    for (const [name, value] of Object.entries(parent)) {
      if (value === undefined) continue;

      if (policy.inherit === 'core') {
        /*
         * 〔core 用精确匹配还是大小写不敏感〕
         * Windows 环境变量名**不区分大小写**（`Path` 和 `PATH` 是同一个）。
         * 所以这里必须大小写不敏感比较，否则 `Path` 会被漏掉 →
         * 命令找不到 exe。
         */
        if (!CORE_ENV_KEEP.some((k) => k.toLowerCase() === name.toLowerCase())) {
          excluded.push(name);
          continue;
        }
      }

      // ── 2 exclude（在 inherit 之后）
      if (matchesEnvPattern(name, excludeRes)) {
        excluded.push(name);
        continue;
      }

      // ── 3 includeOnly
      if (includeRes !== null && !matchesEnvPattern(name, includeRes)) {
        excluded.push(name);
        continue;
      }

      chosen[name] = value;
    }
  }

  // ── 4 set（显式，不受过滤）
  for (const [name, value] of Object.entries(policy.set)) {
    chosen[name] = value;
  }

  return {
    env: chosen,
    excluded,
    keptCount: Object.keys(chosen).length,
  };
}

/**
 * 生成"给模型看的"环境变量摘要。
 *
 * 〔为什么不返回值〕日志/上下文里出现凭证值就等于泄漏。
 * 只报名字与数量，足够诊断"为什么命令跑不起来"。
 */
export function describeEnv(result: BuildEnvResult): string {
  const names = Object.keys(result.env).sort();
  return [
    `保留 ${names.length} 个环境变量：${names.join(', ')}`,
    result.excluded.length > 0
      ? `排除 ${result.excluded.length} 个：${result.excluded.join(', ')}`
      : '没有排除任何变量',
  ].join('\n');
}

// ── 自检：这条策略能挡住什么 ─────────────────────────

/**
 * 检查一份实际环境会漏出哪些"看起来像凭证"的变量。
 *
 * 〔用途〕**配置自检**。如果某个部署把 exclude 配歪了，
 * 这个函数能直接指出"你还会漏出这 3 个变量"。
 *
 * 〔局限〕它用的是和 `exclude` 同一套正则 —— 如果正则本身错，
 * 它也看不出来。所以它是"配置自检"，不是"安全审计"。
 */
export function auditEnvLeaks(
  env: Readonly<Record<string, string>>,
  policy: EnvPolicy,
): readonly string[] {
  const result = buildEnv(env, policy);
  /* 〔注意〕/i 后缀才是 JS 的写法；(?i) 是 PCRE 的，JS 不支持。 */
  const suspicious = /key|token|secret|password|credential|auth/i;
  return Object.keys(result.env).filter((n) => suspicious.test(n));
}
