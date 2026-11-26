#!/usr/bin/env node
/**
 * 生成一次实验运行的工作目录。
 *
 * 用法:
 *   node experiment/make-run.cjs --id arm-a-a1-1 --dest C:\Users\NJHTR\IdeaProjects\jl-exp
 *   node experiment/make-run.cjs --id arm-b-a1-1 --dest C:\Users\NJHTR\IdeaProjects\jl-exp --with-experiment
 *
 * 做的事:
 *   1. 从 CLEAN_COMMIT 导出文件到 <dest>/<id>
 *      —— 用 git archive + tar，产物里没有 .git，因此没有任何历史可查
 *   2. 硬性检查：产物里不许出现 experiment/
 *   3. 建 node_modules junction（让 tsc 离线可用，不走 npx 联网）
 *   4. 跑两个验收脚本，确认基线失败（否则说明基线不干净）
 *   5. Arm A 会额外生成一份可直接粘贴的任务说明（路径已填好，不含实验字样）
 *
 * 为什么要 git archive 而不是 git worktree:
 *   worktree 共享 .git 对象库，agent 可以 git log --all 看到 experiment/ 那个提交。
 *   archive 产物完全无 .git，从结构上消除泄漏。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// ── 参数 ─────────────────────────────────────────────
const args = process.argv.slice(2);
function arg(name, def) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : def;
}
const id = arg('id');
const destRoot = arg('dest');
const withExperiment = args.includes('--with-experiment');
const CLEAN_COMMIT = arg('commit', 'dd359e8');

if (!id || !destRoot) {
  console.error('用法: node make-run.cjs --id <运行id> --dest <父目录> [--with-experiment]');
  process.exit(1);
}

const repo = path.resolve(__dirname, '..');
const runDir = path.join(path.resolve(destRoot), id);
const repoNodeModules = path.join(repo, 'node_modules');

function log(s) { console.log(s); }
function die(s) { console.error('✗ ' + s); process.exit(1); }

// ── 1. 已存在则拒绝覆盖 ─────────────────────────────
if (fs.existsSync(runDir)) die(`目标已存在，先删掉再跑: ${runDir}`);

// ── 2. git archive → tar 导出 ───────────────────────
log(`→ 从 ${CLEAN_COMMIT} 导出到 ${runDir}`);
fs.mkdirSync(runDir, { recursive: true });
try {
  const tarPath = path.join(destRoot, `${id}.tar`);
  execFileSync('git', ['archive', '--format=tar', '-o', tarPath, CLEAN_COMMIT], {
    cwd: repo, stdio: 'pipe', timeout: 120000,
  });
  execFileSync('tar', ['-xf', tarPath, '-C', runDir], { stdio: 'pipe', timeout: 120000 });
  fs.unlinkSync(tarPath);
} catch (e) {
  const out = (e.stdout || Buffer.from('')).toString() + (e.stderr || Buffer.from('')).toString();
  die(`导出失败: ${out.split('\n').slice(0, 5).join('\n')}`);
}

// ── 3. 硬性检查：不许有 experiment/ ─────────────────
if (fs.existsSync(path.join(runDir, 'experiment'))) {
  die('产物里出现了 experiment/ —— 这会泄漏实验设计');
}
if (fs.existsSync(path.join(runDir, '.git'))) {
  die('产物里有 .git —— agent 可以查到后续提交，泄漏风险');
}
log('  ✓ 无 experiment/、无 .git');

// ── 4. 抹掉产物里的实验痕迹 ─────────────────────────
// git archive 导出的 docs/ 里有一节「必须做的对照实验」，明确写着
// 「多 Agent 真的比单 Agent 强吗」。这会让执行者知道自己在被比较，必须摘掉。
if (!withExperiment) {
  const strip = path.join(runDir, 'docs', 'agent-collaboration-design.md');
  if (fs.existsSync(strip)) {
    let t = fs.readFileSync(strip, 'utf8');
    const before = t.length;
    // ① 从 TOC 里删掉这一节的条目
    t = t.replace(/^1\. \[定位\]\(#1-定位\).*必须做的对照实验.*$/m,
                  '1. [定位](#1-定位) — 含 [1.2 与现有产品的差别](#12-与现有产品的差别)、[1.3 不做的事](#13-不做的事也是差别的一部分)');
    // ② 删掉整节正文（### 1.1 ... 到下一个 ### 1.2）
    t = t.replace(/^### 1\.1 必须做的对照实验[\s\S]*?(?=^### 1\.2 )/m, '');
    // ③ 原 1.2 / 1.3 顺次前移成 1.1 / 1.2，避免编号跳空
    t = t.replace(/^### 1\.2 与现有产品的差别$/m, '### 1.1 与现有产品的差别');
    t = t.replace(/^### 1\.3 不做的事（也是差别的一部分）$/m, '### 1.2 不做的事（也是差别的一部分）');
    t = t.replace(/#12-与现有产品的差别/g, '#11-与现有产品的差别');
    t = t.replace(/#13-不做的事也是差别的一部分/g, '#12-不做的事也是差别的一部分');
    fs.writeFileSync(strip, t, 'utf8');
    log(`  ✓ 已摘除 docs 里的「对照实验」一节（${before - t.length} 字符）`);
  }
  // ④ 兜底扫描：产物里不该再出现这些词
  const banned = ['对照实验', 'Arm A', 'Arm B', '多 Agent 真的比单 Agent'];
  const offenders = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(md|txt|json)$/.test(e.name)) {
        const c = fs.readFileSync(p, 'utf8');
        for (const b of banned) if (c.includes(b)) offenders.push(`${path.relative(runDir, p)} 含「${b}」`);
      }
    }
  };
  walk(runDir);
  if (offenders.length) die('产物里仍有实验痕迹:\n  ' + offenders.join('\n  '));
  log('  ✓ 无实验痕迹残留');
}

// ── 5. node_modules junction ────────────────────────
const runNodeModules = path.join(runDir, 'node_modules');
if (!fs.existsSync(repoNodeModules)) die(`原仓库缺 node_modules，先在 ${repo} 跑 pnpm install`);
if (process.platform === 'win32') {
  // junction 不需要管理员权限
  const r = spawnSync('cmd', ['/c', 'mklink', '/J', runNodeModules, repoNodeModules], { stdio: 'pipe' });
  if (r.status !== 0) die('建 junction 失败: ' + (r.stderr || Buffer.from('')).toString());
} else {
  fs.symlinkSync(repoNodeModules, runNodeModules, 'dir');
}
log('  ✓ node_modules 已链接（tsc 可离线使用）');

// ── 5. 基线验收必须失败 ─────────────────────────────
log('→ 基线验收（两个都应失败）');
for (const [name, script] of [['a1', 'a1.cjs'], ['b1', 'b1.cjs']]) {
  const r = spawnSync('node', [path.join(__dirname, 'accept', script), runDir], { stdio: 'pipe', timeout: 300000 });
  const out = (r.stdout || Buffer.from('')).toString();
  if (r.status === 0) die(`${name} 验收在基线上通过了 —— 基线不干净`);
  const tail = out.trim().split('\n').slice(-2).join(' | ');
  log(`  ✓ ${name} 正确失败 (退出码 ${r.status}): ${tail}`);
}

// ── 6. Arm A：生成可直接粘贴的任务说明 ──────────────
if (!withExperiment) {
  const briefPath = path.join(path.resolve(destRoot), `${id}-brief.txt`);
  fs.writeFileSync(briefPath, buildBrief(runDir), 'utf8');
  log(`\n✓ 运行目录: ${runDir}`);
  log(`✓ 任务说明: ${briefPath}   ← 把这个文件的内容整段发给执行者`);
  log(`  （说明里已填好 ${runDir} 这个路径，且不含任何实验字样）`);
} else {
  log(`\n✓ 运行目录: ${runDir}（含 experiment/，供 Arm B 协调者使用）`);
}

// ── 任务说明生成 ────────────────────────────────────
function buildBrief(dir) {
  return `在这个目录里完成下面两个任务：

${dir}

===== 任务 1：补测试 =====

给下面 5 个模块各写一个测试文件：

  local/test/config.test.ts
  local/test/conversation.test.ts
  local/test/dict-codes.test.ts
  local/test/fsx.test.ts
  local/test/identity.test.ts

对应源码是 local/src/config.ts、conversation.ts、dict-codes.ts、fsx.ts、identity.ts。

要求：
- 每个测试文件至少 5 个测试用例
- 每个用例用顶层 test(...) 声明，不要用 describe / it
- 覆盖真实行为，不要写 assert.ok(true) 这类空断言
- 覆盖边界：空输入、非法输入、重复调用等
- 涉及文件系统的测试用 fs.mkdtemp 建临时目录，测完清理
- 用 node:test + node:assert/strict，风格参考现有的 local/test/message.test.ts
- 不要修改现有测试；现有 56 个测试必须继续通过
- 如果发现源码有真 bug，修掉并在注释里说明

做完要求：pnpm local:test 编译通过、全部通过（fail 0）、测试总数 ≥ 76

===== 任务 2：补丁解析器 =====

新建 local/src/patch.ts，实现补丁解析器和定位器，并在 local/src/index.ts 加一行 re-export。

导出两个函数。

【parsePatch(text: string): ParsedPatch】

补丁格式（简化版 unified diff）：

  *** Begin Patch
  *** Update File: src/foo.ts
  @@ function hello @@
   const a = 1;
  -const b = 2;
  +const b = 3;
  +const c = 4;
  *** End Patch

行前缀含义：空格 = 上下文行，- = 删除行，+ = 新增行，@@ = 可选锚点。
没有 @@ 行时，*** Update File: 之后的第一个内容行隐式开启一个 anchor=null 的 hunk。

返回结构：

  PatchHunk {
    anchor: string | null        // @@ ... @@ 里的文本，没有则 null
    context: string[]            // 上下文行（不含空格前缀）
    removed: string[]            // 删除行（不含 - 前缀）
    added: string[]              // 新增行（不含 + 前缀）
    startLine: number            // hunk 在补丁文本中的起始行号（1-based）
  }
  ParsedPatch {
    files: Array<{ path: string; hunks: PatchHunk[] }>
  }

【locateHunk(content: string, hunk: PatchHunk): number | null】

在文件内容里找到这个 hunk 该应用的位置：
- 有 anchor：先找包含 anchor 的那一行，再从那一行向后匹配 context+removed 序列
- 无 anchor：从文件开头顺序扫描，找第一处匹配 context+removed 序列的位置
- 匹配成功返回匹配到的第一行（context 首行）的行号（0-based），不是 anchor 所在行
- 行与行比较时忽略行首尾空白（补丁里的上下文行剥掉一个空格前缀后不带缩进，
  而文件里同一行通常有缩进）
- 匹配失败返回 null

错误处理：解析失败抛 Error，message 必须包含下列关键字之一：
- 没有 *** Begin Patch 开头        -> message 含 "Begin Patch"
- 没有 *** End Patch 结尾          -> message 含 "End Patch"
- *** Update File: 后没有路径      -> message 含 "Update File"
- hunk 里既没有 + 也没有 -         -> message 含 "empty hunk"
- 出现无法识别的行                 -> message 含 "unexpected line"

要求：
- 只新建 patch.ts，不修改其他源码（index.ts 的 re-export 除外）
- 两个函数都是纯函数，不碰文件系统
- 导出 PatchHunk 和 ParsedPatch 两个类型
- 现有 56 个测试必须继续通过

===== 完成后 =====

告诉我两个任务的完成情况：做了什么、遇到什么问题、pnpm local:test 的结果。
`;
}
