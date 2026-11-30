#!/usr/bin/env node
/** 破坏验证：移除外来包 ACE（§17 第 48 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = 'sandbox/src/acl_repair.rs';
const BAK = '.loop/rf.bak';
const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const DUMP = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'probe_dacl_dump.exe');

function sh(cmd, args, cwd) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 600000, cwd });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function writeWithRetry(file, content, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, content, 'utf8');
      return;
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

function readWithRetry(file, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

function build() {
  const b = sh('cargo', ['build', '--release', '--bin', 'jlc-sandbox'], 'sandbox');
  return b.code === 0 ? { ok: true, err: '' } : { ok: false, err: b.out.slice(0, 300) };
}

/**
 * 跑真正的测试套件，返回失败的测试名。
 *
 * 〔为什么用这个做判据〕
 * 自己写场景判断会**比测试套件弱** ——
 * 实测破坏 ④（DACL 传 None）让 pkgAfter=0、code=0，
 * 我的旧判据判成"没抓到"，但测试套件里的
 * "非包 ACE 条数不变"会挂（NULL DACL 把 ACE 全抹了）。
 *
 * **破坏验证必须用与测试套件相同的口径。**
 */
function runSuite() {
  const r = sh('node', ['--test', 'local/dist/test/acl-remove-foreign.test.js']);
  const failed = [];
  for (const line of r.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return failed;
}

/** 造一个带外来包 ACE 的目录，跑清理，返回 {pkgBefore, pkgAfter, code}。 */
function scenario() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rfd-'));
  const dir = path.join(tmp, 'dir');
  fs.mkdirSync(dir);
  spawnSync('icacls', [dir, '/grant', '*S-1-15-2-1-2-3:(OI)(CI)(M)'], { encoding: 'utf8', timeout: 30000 });
  spawnSync('icacls', [dir, '/grant', '*S-1-15-2-9-8-7:(OI)(CI)(M)'], { encoding: 'utf8', timeout: 30000 });

  const countPkg = (d) => {
    const r = spawnSync(DUMP, [d], { encoding: 'utf8', timeout: 60000 });
    return (r.stdout || '').split('\n').filter((l) => l.includes('S-1-15-2-')).length;
  };

  const before = countPkg(dir);
  const r = spawnSync(EXE, ['--repair-remove-package', dir], { encoding: 'utf8', timeout: 60000 });
  const after = countPkg(dir);
  fs.rmSync(tmp, { recursive: true, force: true });
  return { pkgBefore: before, pkgAfter: after, code: r.status, stdout: r.stdout || '' };
}

console.log('=== 破坏验证：移除外来包 ACE ===\n');

const original = readWithRetry(SRC);
writeWithRetry(BAK, original);

{
  const b = build();
  if (!b.ok) { console.log('基线编译失败:', b.err); process.exit(1); }
  const s = scenario();
  console.log(`基线：外来包 ACE ${s.pkgBefore} → ${s.pkgAfter}，退出码 ${s.code}（期望 2 → 0，0）`);
  if (s.pkgAfter !== 0) { console.log('基线场景就失败了'); process.exit(1); }
  const baseFailed = runSuite();
  console.log(`基线测试套件：失败 ${baseFailed.length} 条（期望 0）`);
  if (baseFailed.length > 0) {
    for (const f of baseFailed) console.log('  ' + f);
    process.exit(1);
  }
}

const breaks = [
  {
    name: '① 不判 S-1-15-2-* 前缀（什么 SID 都删）',
    from: '            if !sid_str.starts_with("S-1-15-2-") {',
    to: '            if false {',
  },
  {
    name: '② 不构造 REVOKE（revokes 为空）',
    from: '            revokes.push(e);',
    to: '            let _ = e;',
  },
  {
    name: '③ 验证写成"还在就成功"（反了）',
    from: '        let verified = !still_there;',
    to: '        let verified = still_there;',
  },
  {
    /*
     * 〔为什么改写法〕
     * 原写法插入了新语句但原调用还在 → 括号不匹配 → 编译失败。
     *
     * 改：把 "Some(new_dacl)" 改成 "None" ——
     * 那是类型合法（Option<*const ACL>）、行为错（不写 DACL）的形态。
     */
    name: '④ 不写回 DACL（传 None）',
    from: '            Some(new_dacl),\n            None,\n        );\n        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));\n        let _ = LocalFree(HLOCAL(sd.0));\n\n        let completed = code3.0 == 0;\n        if !completed {\n            if code3.0 == 5 {\n                eprintln!(\n                    "jlc-sandbox-note: REPAIR_REFUSED —— ACCESS_DENIED，本进程无权修改该目录的 DACL"\n                );\n                return RepairOutcome::refused(before);\n            }\n            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetNamedSecurityInfoW: {}", code3.0);\n            return RepairOutcome::grant_failed(before);\n        }\n\n        /* ── ④ 重新读取验证 ── */\n        let after_count = read_ace_count(path);',
    to: '            None,\n            None,\n        );\n        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));\n        let _ = LocalFree(HLOCAL(sd.0));\n\n        let completed = code3.0 == 0;\n        if !completed {\n            if code3.0 == 5 {\n                eprintln!(\n                    "jlc-sandbox-note: REPAIR_REFUSED —— ACCESS_DENIED，本进程无权修改该目录的 DACL"\n                );\n                return RepairOutcome::refused(before);\n            }\n            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetNamedSecurityInfoW: {}", code3.0);\n            return RepairOutcome::grant_failed(before);\n        }\n\n        /* ── ④ 重新读取验证 ── */\n        let after_count = read_ace_count(path);',
  },
];

let pass = 0;
let fail = 0;
const ck = (name, ok, detail) => {
  if (ok) { console.log('  ✓ ' + name); pass += 1; }
  else { console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); fail += 1; }
};

for (const b2 of breaks) {
  const cur = readWithRetry(BAK);
  console.log(`\n${b2.name}`);

  if (!cur.includes(b2.from)) {
    console.log('  ✗ 锚点不匹配');
    console.log('    缺: ' + b2.from.trim().slice(0, 70));
    ck(b2.name, false, '锚点');
    continue;
  }

  const broken = cur.replace(b2.from, b2.to);
  let built = false;
  let s = { pkgBefore: 0, pkgAfter: -1, code: null, stdout: '' };
  try {
    writeWithRetry(SRC, broken);
    const bb = build();
    built = bb.ok;
    if (built) s = scenario();
  } finally {
    writeWithRetry(SRC, original);
  }

  if (!built) {
    console.log('  ✗ 破坏后编译失败——破坏无效');
    ck(b2.name, false, '编译');
    continue;
  }

  /*
   * 〔判据：跑真正的测试套件〕
   * 见 runSuite 的注释 —— 自己写场景判断会比测试套件弱。
   */
  console.log(`  破坏后场景：外来包 ACE ${s.pkgBefore} → ${s.pkgAfter}，退出码 ${s.code}`);
  const failed = runSuite();
  console.log(`  测试套件失败 ${failed.length} 条`);
  for (const f of failed.slice(0, 3)) console.log('    ' + f);
  ck('测试套件抓到回归', failed.length > 0, `失败 ${failed.length} 条`);
}

{
  writeWithRetry(SRC, original);
  const bb = build();
  if (!bb.ok) { console.log('还原编译失败:', bb.err); fail += 1; }
  const s = scenario();
  console.log(`\n还原后：${s.pkgBefore} → ${s.pkgAfter}，退出码 ${s.code}`);
  const failedAfter = runSuite();
  console.log(`还原后测试套件：失败 ${failedAfter.length} 条（期望 0）`);
  ck('还原后恢复正常', s.pkgAfter === 0 && s.code === 0 && failedAfter.length === 0);
}

fs.unlinkSync(BAK);

console.log('\n================ 汇总 ================');
console.log(`  通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
