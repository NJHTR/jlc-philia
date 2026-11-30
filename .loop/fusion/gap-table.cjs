const fs = require('fs');

/*
 * 精确差距表：按功能域对齐三方能力。
 *
 * 〔怎么判"有"与"没有"〕
 * 不按行数、不按文件数 —— 按**功能特征**：
 * 这个域里最关键的机制，我们有没有对应实现？
 * 判定依据是我方源码里是否有对应函数（不是靠印象）。
 */

const ours = JSON.parse(fs.readFileSync('.loop/fusion/ours.json', 'utf8'));
const inv = JSON.parse(fs.readFileSync('.loop/fusion/inventory.json', 'utf8'));

/** 我方全部函数名（Rust + TS） */
const ourNames = new Set();
for (const f of ours.rust) for (const i of f.items) ourNames.add(i.name.toLowerCase());
for (const f of ours.ts) for (const i of f.items) ourNames.add(i.name.toLowerCase());

/** 我方全部源码文本（用于特征匹配） */
const ourText = [
  ...ours.rust.map((f) => fs.readFileSync('sandbox/src/' + f.file, 'utf8')),
  ...ours.ts.map((f) => fs.readFileSync('local/src/' + f.file, 'utf8')),
].join('\n');

/** 某一家某域的全部函数名 */
function namesIn(proj, fileRe) {
  const out = [];
  for (const f of inv[proj]) {
    if (f.isTest) continue;
    if (!fileRe.test(f.file)) continue;
    for (const i of f.items) out.push({ name: i.name, file: f.file, line: i.line, kind: i.kind });
  }
  return out;
}

/*
 * 能力清单：每个条目 = 一个「必须有的机制」。
 * codexWhere / dshWhere = 在该家的哪个文件里找证据。
 * ourCheck = 我们是否有的判定依据（函数名或源码特征）。
 */
const CAPS = [
  // ── token ──
  {
    id: 'T1',
    domain: 'token',
    cap: 'CreateRestrictedToken + DISABLE_MAX_PRIVILEGE',
    codex: /token\.rs/,
    dsh: /token\.ts/,
    our: () => /CreateRestrictedToken/.test(ourText) && /DISABLE_MAX_PRIVILEGE/.test(ourText),
  },
  {
    id: 'T2',
    domain: 'token',
    cap: 'WRITE_RESTRICTED 标志',
    codex: /token\.rs/,
    dsh: /token\.ts/,
    our: () => /WRITE_RESTRICTED/.test(ourText),
  },
  {
    id: 'T3',
    domain: 'token',
    cap: 'restricting SID 列表（logonSid/Everyone/workspace/temp）',
    codex: /token\.rs/,
    dsh: /token\.ts/,
    our: () => /logonSid|logon_sid/i.test(ourText) && /workspace.*sid/i.test(ourText),
  },
  {
    id: 'T4',
    domain: 'token',
    cap: '令牌降级为 Low 完整性',
    codex: /token\.rs/,
    dsh: /token\.ts/,
    our: () => /TOKEN_MANDATORY_LABEL|SetTokenInformation/.test(ourText),
  },
  {
    id: 'T5',
    domain: 'token',
    cap: '遍历令牌计算 SID 大小（两步调用）',
    codex: /token\.rs|token_user\.rs/,
    dsh: /token\.ts/,
    our: () => /GetTokenInformation/.test(ourText),
  },

  // ── acl ──
  {
    id: 'A1',
    domain: 'acl',
    cap: '授 ACE（SetEntriesInAclW + SetNamedSecurityInfoW）',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /SetEntriesInAclW/.test(ourText) && /SetNamedSecurityInfoW/.test(ourText),
  },
  {
    id: 'A2',
    domain: 'acl',
    cap: '撤销 ACE（REVOKE_ACCESS）',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /REVOKE_ACCESS/.test(ourText),
  },
  {
    id: 'A3',
    domain: 'acl',
    cap: '父目录 FILE_DELETE_CHILD deny（D1）',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /FILE_DELETE_CHILD|DELETE_CHILD/.test(ourText),
  },
  {
    id: 'A4',
    domain: 'acl',
    cap: 'Low 完整性标签 ACL（D2）',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /SYSTEM_MANDATORY_LABEL|LABEL_SECURITY_INFORMATION/.test(ourText),
  },
  {
    id: 'A5',
    domain: 'acl',
    cap: '精确 ACE 比对（避免重复授）',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /has_full_access_for_user|hasExact/.test(ourText),
  },
  {
    id: 'A6',
    domain: 'acl',
    cap: '★ 读白名单解析（glob → 具体路径）',
    codex: /deny_read_resolver\.rs/,
    dsh: null,
    our: () => /deny_read|unreadable/i.test(ourText),
  },
  {
    id: 'A7',
    domain: 'acl',
    cap: '★ deny-read ACL 的增量状态',
    codex: /deny_read_state\.rs|deny_read_acl\.rs/,
    dsh: null,
    our: () => /deny_read_acl_state|denyReadState/.test(ourText),
  },
  {
    id: 'A8',
    domain: 'acl',
    cap: '★ 授予对象的生命周期（standing/revocable）',
    codex: null,
    dsh: /grant\.ts/,
    our: () => /AclWriteGrant|standingPaths|revocable/.test(ourText),
  },
  {
    id: 'A9',
    domain: 'acl',
    cap: '路径级互斥锁（并发改 DACL）',
    codex: /read_acl_mutex\.rs/,
    dsh: /acl\.ts/,
    our: () => /withPathLock|pathLock|read_acl_mutex/.test(ourText),
  },
  {
    id: 'A10',
    domain: 'acl',
    cap: '★ 拒绝 reparse point（符号链接目录）',
    codex: /no_reparse_dir\.rs/,
    dsh: null,
    our: () => /reparse/i.test(ourText),
  },
  {
    id: 'A11',
    domain: 'acl',
    cap: '所有者可信校验（trusted system owner）',
    codex: /acl\.rs/,
    dsh: null,
    our: () => /trusted_system_owner|trustedOwner/.test(ourText),
  },
  {
    id: 'A12',
    domain: 'acl',
    cap: '拒绝把文件系统根当工作区',
    codex: /acl\.rs/,
    dsh: /acl\.ts/,
    our: () => /filesystem_root|fsRoot|根目录/.test(ourText),
  },

  // ── identity ──
  {
    id: 'I1',
    domain: 'identity',
    cap: '★ 专用沙箱账号创建（含组）',
    codex: /sandbox_users\.rs/,
    dsh: null,
    our: () => /NetUserAdd|CreateWellKnownSid/.test(ourText),
  },
  {
    id: 'I2',
    domain: 'identity',
    cap: '★ 密码 DPAPI 加密存储',
    codex: /sandbox_users\.rs/,
    dsh: null,
    our: () => /CryptProtectData|DPAPI/.test(ourText),
  },
  {
    id: 'I3',
    domain: 'identity',
    cap: '★ LogonUser 拿账号令牌',
    codex: /identity\.rs/,
    dsh: null,
    our: () => /LogonUser/.test(ourText),
  },
  {
    id: 'I4',
    domain: 'identity',
    cap: '★ setup marker + 版本校验',
    codex: /identity\.rs|setup\.rs/,
    dsh: null,
    our: () => /setupMarker|installed\.json/.test(ourText),
  },
  {
    id: 'I5',
    domain: 'identity',
    cap: '★ 隐藏账号（hide_users）',
    codex: /hide_users\.rs/,
    dsh: null,
    our: () => /hide_user|HideUser/.test(ourText),
  },
  {
    id: 'I6',
    domain: 'identity',
    cap: '保留的登录会话（retained logons）',
    codex: /retained_logons\.rs/,
    dsh: null,
    our: () => /retained_logon/.test(ourText),
  },

  // ── setup ──
  {
    id: 'S1',
    domain: 'setup',
    cap: '★ 提权 helper 存在与查找',
    codex: /setup\.rs/,
    dsh: null,
    our: () => /setup_exe|helper.*exe/i.test(ourText),
  },
  {
    id: 'S2',
    domain: 'setup',
    cap: '★ setup singleflight（并发只跑一次）',
    codex: /setup\.rs/,
    dsh: null,
    our: () => /singleflight/.test(ourText),
  },
  {
    id: 'S3',
    domain: 'setup',
    cap: '★ payload 下发（base64 + 长度）',
    codex: /setup\.rs|provisioning_client\.rs/,
    dsh: null,
    our: () => /payload/i.test(ourText),
  },
  {
    id: 'S4',
    domain: 'setup',
    cap: '★ helper 失败上报',
    codex: /setup_error\.rs/,
    dsh: null,
    our: () => /setup_error|SetupError/.test(ourText),
  },

  // ── helper ──
  {
    id: 'H1',
    domain: 'helper',
    cap: '★ helper 物化（复制到稳定路径）',
    codex: /helper_materialization/,
    dsh: null,
    our: () => /helper_material|helper\.exe/.test(ourText),
  },
  {
    id: 'H2',
    domain: 'helper',
    cap: '★ command-runner 独立进程',
    codex: /command_runner/,
    dsh: /runner\.ts/,
    our: () => /command_runner|commandRunner/.test(ourText),
  },
  {
    id: 'H3',
    domain: 'helper',
    cap: '★ elevated runner IPC（管道协议）',
    codex: /runner_client\.rs|ipc_framed\.rs/,
    dsh: null,
    our: () => /ipc|runner_client/i.test(ourText),
  },

  // ── spawn ──
  {
    id: 'P1',
    domain: 'spawn',
    cap: 'CreateProcessAsUserW（受限令牌建进程）',
    codex: /spawn_prep\.rs|wrapper\.rs/,
    dsh: /spawn\.ts/,
    our: () => /CreateProcessAsUserW/.test(ourText),
  },
  {
    id: 'P2',
    domain: 'spawn',
    cap: 'winsta0\\\\default 桌面',
    codex: /desktop\.rs/,
    dsh: /spawn\.ts/,
    our: () => /winsta0/.test(ourText),
  },
  {
    id: 'P3',
    domain: 'spawn',
    cap: '★ 私有桌面/窗口站',
    codex: /desktop\.rs/,
    dsh: null,
    our: () => /CreateDesktopW|CreateWindowStationW/.test(ourText),
  },
  {
    id: 'P4',
    domain: 'spawn',
    cap: 'stdio 桥接（管道重定向）',
    codex: /stdio_bridge/,
    dsh: /runner\.ts/,
    our: () => /stdio|pipe/.test(ourText),
  },

  // ── job ──
  {
    id: 'J1',
    domain: 'job',
    cap: 'Job Object 配额（进程数/内存/CPU）',
    codex: /process\.rs/,
    dsh: null,
    our: () => /SetInformationJobObject/.test(ourText),
  },
  {
    id: 'J2',
    domain: 'job',
    cap: '嵌套 Job 探测 + 降级',
    codex: /process\.rs/,
    dsh: null,
    our: () => /IsProcessInJob/.test(ourText),
  },
  {
    id: 'J3',
    domain: 'job',
    cap: 'PID 树兜底清理',
    codex: /process\.rs/,
    dsh: null,
    our: () => /pidtree|pid_tree|Toolhelp/i.test(ourText),
  },

  // ── wfp ──
  {
    id: 'W1',
    domain: 'wfp',
    cap: '★ WFP 引擎 + sublayer + filter',
    codex: /wfp\.rs/,
    dsh: null,
    our: () => /FwpmFilterAdd0|FwpmSubLayerAdd0/.test(ourText),
  },
  {
    id: 'W2',
    domain: 'wfp',
    cap: '★ 按 SID 的 BLOCK 过滤器规格',
    codex: /filter_specs\.rs/,
    dsh: null,
    our: () => /FWP_ACTION_BLOCK/.test(ourText),
  },
  {
    id: 'W3',
    domain: 'wfp',
    cap: '★ persistent 规则（进程退出仍生效）',
    codex: /wfp\.rs|wfp_setup\.rs/,
    dsh: null,
    our: () => /FWPM_SESSION_FLAG|persistent/i.test(ourText),
  },

  // ── policy ──
  {
    id: 'Y1',
    domain: 'policy',
    cap: '三模式（read-only / workspace-write / danger-full-access）',
    codex: null,
    dsh: /policy\.ts|session-mode\.ts/,
    our: () => /read-only|workspace-write|danger-full-access/.test(ourText),
  },
  {
    id: 'Y2',
    domain: 'policy',
    cap: '★ external-sandbox 模式',
    codex: null,
    dsh: /index\.ts/,
    our: () => /external-sandbox|ExternalSandbox/.test(ourText),
  },
  {
    id: 'Y3',
    domain: 'policy',
    cap: '★ 策略里带 network 字段',
    codex: null,
    dsh: /policy\.ts/,
    our: () => /network.*policy|policy.*network/i.test(ourText),
  },
  {
    id: 'Y4',
    domain: 'policy',
    cap: '升权阶梯',
    codex: null,
    dsh: /escalation\.ts/,
    our: () => /ESCALATION_LADDER|escalation/i.test(ourText),
  },

  // ── env ──
  {
    id: 'E1',
    domain: 'env',
    cap: '环境变量裁剪（exclude/includeOnly/set）',
    codex: /env\.rs/,
    dsh: null,
    our: () => /buildEnv|ENV_EXCLUDE/.test(ourText),
  },

  // ── uninstall ──
  {
    id: 'U1',
    domain: 'uninstall',
    cap: '★ 卸载：账号/组/防火墙/进程',
    codex: /uninstall_windows/,
    dsh: null,
    our: () => /uninstall/i.test(ourText),
  },
  {
    id: 'U2',
    domain: 'uninstall',
    cap: '孤儿检测',
    codex: /uninstall_windows/,
    dsh: null,
    our: () => /orphan/i.test(ourText),
  },

  // ── fs ──
  {
    id: 'F1',
    domain: 'fs',
    cap: 'FileFence 写围栏',
    codex: null,
    dsh: null,
    our: () => /file-fence|FileFence/.test(ourText),
  },
  {
    id: 'F2',
    domain: 'fs',
    cap: '硬链接检测（nlink>1）',
    codex: null,
    dsh: null,
    our: () => /nlink/.test(ourText),
  },
];

const rows = [];
let have = 0;
let miss = 0;
for (const c of CAPS) {
  const codexN = c.codex === null ? 0 : namesIn('codex', c.codex).length;
  const dshN = c.dsh === null ? 0 : namesIn('dsh', c.dsh).length;
  const oursOk = c.our();
  if (oursOk) have += 1; else miss += 1;
  rows.push({ id: c.id, domain: c.domain, cap: c.cap, codexN, dshN, ours: oursOk });
}

/* 输出 */
const pad = (s, n) => String(s).padEnd(n);
console.log('=== 能力差距表 ===\n');
console.log(pad('ID', 5) + pad('域', 11) + pad('能力', 46) + pad('codex', 7) + pad('dsh', 6) + '我方');
console.log('-'.repeat(90));
let curDomain = '';
for (const r of rows) {
  if (r.domain !== curDomain) {
    curDomain = r.domain;
    console.log('');
  }
  console.log(
    pad(r.id, 5) + pad(r.domain, 11) + pad(r.cap.replace('★ ', ''), 46) + pad(r.codexN || '-', 7) + pad(r.dshN || '-', 6) + (r.ours ? '✅' : '❌'),
  );
}

console.log('\n' + '='.repeat(60));
console.log(`能力项总数: ${CAPS.length}`);
console.log(`我方已有  : ${have}`);
console.log(`我方缺失  : ${miss}`);
const starred = CAPS.filter((c) => c.cap.startsWith('★'));
const starredMiss = starred.filter((c) => !c.our());
console.log(`★ 关键缺失: ${starredMiss.length} / ${starred.length}`);

fs.writeFileSync(
  '.loop/fusion/gaps.json',
  JSON.stringify({ total: CAPS.length, have, miss, rows, starredMiss: starredMiss.map((c) => c.id) }, null, 2),
  'utf8',
);
console.log('\n写入 .loop/fusion/gaps.json');
