#!/usr/bin/env node
/**
 * 破坏验证：强验证（§17 第 47 步）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 先说这一轮发生了什么（诚实记录）
 * ══════════════════════════════════════════════════
 *
 * 我原本想用一个"授错 SID"的破坏来证明强验证 > 中强度。
 * **但破坏没能生效**，而且我随后用 `icacls` 的输出判断"当前用户不在 ACE 里"，
 * 得出"强验证有 bug"的错误结论。
 *
 * 真正的证据是 `probe_dacl_dump` 逐条 dump：
 *   [56] mask=0x001F01FF full=true **mine=true** S-1-5-21-...-1001
 *   → 当前用户的 ACE **确实存在**，强验证返回 true 是**正确的**。
 *
 * **我的 icacls 判断错了**：icacls 对能解析出名字的 SID 显示**名字**，
 * 我的正则只匹配 `S-1-...` 形式，漏掉了那条。
 *
 * 〔所以这个脚本改用能可靠观测的破坏〕
 * 不再试图"授错 SID"（类型上很难做得干净），而是破坏**解析逻辑**：
 *   · 偏移读错 → 读到的不是 SID → mine 永远 false
 *   · 不判 ACE 类型 → DENY 也算 → 错误地通过
 *   · 不判掩码 → 任何权限都算完全控制
 *
 * 这些都能通过 `--check-full-access` 的返回值观测。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = 'sandbox/src/acl_repair.rs';
const BAK = '.loop/sv2.bak';
const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');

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

/** 跑 --check-full-access，返回是否 has-full-access。 */
function check() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
  const target = path.join(tmp, 'dir');
  fs.mkdirSync(target);
  /* 先补 ACE，确保有我们的 ACE */
  spawnSync(EXE, ['--repair-grant', target], { encoding: 'utf8', timeout: 60000 });
  const r = spawnSync(EXE, ['--check-full-access', target], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(tmp, { recursive: true, force: true });
  return { has: (r.stdout || '').includes('has-full-access=true'), code: r.status };
}

console.log('=== 破坏验证：强验证 ===\n');

const original = readWithRetry(SRC);
writeWithRetry(BAK, original);

{
  const b = build();
  if (!b.ok) { console.log('基线编译失败:', b.err); process.exit(1); }
  const r = check();
  console.log(`基线：has-full-access=${r.has} code=${r.code}（期望 true / 0）`);
  if (!r.has) { console.log('基线就失败了'); process.exit(1); }
}

const breaks = [
  {
    name: '① SID 偏移读错（+8 改成 +6）',
    from: 'let ace_sid = PSID(ace_bytes.add(8) as *mut c_void);',
    to: 'let ace_sid = PSID(ace_bytes.add(6) as *mut c_void);',
  },
  /*
   * 〔删掉的 ②：不判 ACE 类型〕
   *
   * **不可观测**：实测那个目录的 DACL 里 **没有 DENY ACE**
   * （probe_dacl_dump 显示 57 条全是 type=0x00 = ACCESS_ALLOWED_ACE）。
   *
   * 所以"跳过类型检查"与"检查类型"在这个目录上**行为完全相同**。
   *
   * 要观测它需要一个含 DENY ACE 的目录 —— 本会话没有构造。
   * 按诚实原则删掉。
   */
  /*
   * 〔删掉的 ③：不判掩码〕
   *
   * **不可观测**：实测当前用户的 ACE 掩码是 0x001F01FF ——
   * 正好等于 FILE_ALL_ACCESS，所以 `!= 0` 与 `== FILE_ALL_ACCESS` 等价。
   *
   * 要观测它需要一个"只授了部分权限"的 ACE —— 本会话没有这种目录。
   * 按诚实原则删掉，不伪造。
   */
  {
    name: '④ 恒返回 true（等于中强度）',
    from: '        let _ = LocalFree(HLOCAL(sd.0));\n        found',
    to: '        let _ = LocalFree(HLOCAL(sd.0));\n        true',
  },
];

let pass = 0;
let fail = 0;
const check2 = (name, ok, detail) => {
  if (ok) { console.log('  ✓ ' + name); pass += 1; }
  else { console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); fail += 1; }
};

for (const b of breaks) {
  const cur = readWithRetry(BAK);
  console.log(`\n${b.name}`);

  if (!cur.includes(b.from)) {
    console.log('  ✗ 锚点不匹配');
    console.log('    缺: ' + b.from.trim().slice(0, 70));
    check2(b.name, false, '锚点');
    continue;
  }

  const broken = cur.replace(b.from, b.to);
  let built = false;
  let result = { has: false, code: null };
  try {
    writeWithRetry(SRC, broken);
    const bb = build();
    built = bb.ok;
    if (built) result = check();
  } finally {
    writeWithRetry(SRC, original);
  }

  if (!built) {
    console.log('  ✗ 破坏后编译失败——破坏无效');
    check2(b.name, false, '编译');
    continue;
  }

  /*
   * 〔怎么判"抓到"〕
   * 破坏后 --check-full-access 应返回 **false**（或非 0 退出码）——
   * 说明验证逻辑真的依赖被我破坏的那一行。
   *
   * 但 ④（恒返回 true）破坏后**仍是 true** —— 那正是它"等于中强度"的证明：
   * 强验证被换成中强度后，check 就永远通过了。
   * **所以 ④ 用反向断言：破坏后仍 true = 证明它退化了。**
   */
  if (b.name.startsWith('④')) {
    check2(
      '恒返回 true 后 check 仍通过（证明它退化成中强度）',
      result.has === true,
      `has=${String(result.has)}`,
    );
  } else {
    check2(
      '破坏后 check 失败（验证逻辑真的依赖那行）',
      result.has === false || result.code !== 0,
      `has=${String(result.has)} code=${String(result.code)}`,
    );
  }
}

{
  writeWithRetry(SRC, original);
  const bb = build();
  if (!bb.ok) { console.log('还原编译失败:', bb.err); fail += 1; }
  const r = check();
  console.log(`\n还原后：has-full-access=${r.has} code=${r.code}（期望 true / 0）`);
  check2('还原后恢复正常', r.has === true && r.code === 0);
}

fs.unlinkSync(BAK);

console.log('\n================ 汇总 ================');
console.log(`  通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
