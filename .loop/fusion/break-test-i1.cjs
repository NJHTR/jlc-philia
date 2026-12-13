const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I1 建账号与组
//
// 核心安全属性：
//   ① ERROR_ALIAS_EXISTS(1379) 与 NERR_GROUP_EXISTS(2223) 视为成功（幂等）
//   ② UF_SCRIPT | UF_DONT_EXPIRE_PASSWD 必须设置
//   ③ 新建账号不带 UF_ACCOUNTDISABLE
//   ④ NetUserAdd 失败只重置密码，不重设 flags（保企业策略）
//   ⑤ 密码四类齐全（3.2% 纯随机失败率的防护）
//   ⑥ shuffle 生效（前 4 位不固定顺序）
//   ⑦ Users 组查不到不阻断；加组失败不阻断

const SRC = 'sandbox/src/accounts.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');

function withFile(content, fn) {
  try {
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

function runTests() {
  const r = spawnSync('cargo', ['test', '--lib', 'accounts'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true;
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));

  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  return { kind: found && failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 锚点不匹配`);
    return false;
  }
  const r = withFile(modified, () => runTests());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 6).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：I1 建账号与组 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 不接受 ERROR_ALIAS_EXISTS
results.push(
  scenario(
    '① 不接受 ERROR_ALIAS_EXISTS(1379)',
    (t) => t.replace(
      'let ok = status == NERR_SUCCESS\n        || status == ERROR_ALIAS_EXISTS\n        || status == NERR_GROUP_EXISTS;',
      'let ok = status == NERR_SUCCESS;',
    ),
    true,
  ),
);

// ② 不设 UF_DONT_EXPIRE_PASSWD
results.push(
  scenario(
    '② 不设 UF_DONT_EXPIRE_PASSWD',
    (t) => t.replace(
      'UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | additional',
      'UF_SCRIPT | additional',
    ),
    true,
  ),
);

// ③ 新建账号带 UF_ACCOUNTDISABLE
results.push(
  scenario(
    '③ 新建账号带 UF_ACCOUNTDISABLE',
    (t) => t.replace(
      'UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | additional',
      'UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | UF_ACCOUNTDISABLE | additional',
    ),
    true,
  ),
);

// ④ 密码生成不做四类优先（纯随机）
results.push(
  scenario(
    '④ 密码不四类优先（纯随机，会缺类）',
    (t) => t.replace(
      `    /* ① 四类各取一个 */
    for class in PASSWORD_CLASSES.iter() {
        let idx = rng.gen_range(class.len());
        bytes.push(class[idx]);
    }

    /* ② 其余从合并字母表随机取 */
    let alphabet: Vec<u8> = PASSWORD_CLASSES.concat();
    while bytes.len() < PASSWORD_LEN {
        let idx = rng.gen_range(alphabet.len());
        bytes.push(alphabet[idx]);
    }`,
      `    /* 破坏：纯随机，不做四类优先 */
    let alphabet: Vec<u8> = PASSWORD_CLASSES.concat();
    while bytes.len() < PASSWORD_LEN {
        let idx = rng.gen_range(alphabet.len());
        bytes.push(alphabet[idx]);
    }`,
    ),
    true,
  ),
);

// ⑤ 不 shuffle
results.push(
  scenario(
    '⑤ 不做 shuffle（前 4 位字符类固定）',
    (t) => t.replace('    shuffle(&mut bytes, rng);', '    /* 破坏：不 shuffle */'),
    true,
  ),
);

// ⑥ 密码不等于 24 长度
results.push(
  scenario(
    '⑥ 密码长度改成 12',
    (t) => t.replace('pub const PASSWORD_LEN: usize = 24;', 'pub const PASSWORD_LEN: usize = 12;'),
    true,
  ),
);

// ⑦ NetUserAdd 失败后不重置密码（直接报错）
results.push(
  scenario(
    '⑦ NetUserAdd 失败后不尝试改密码',
    (t) => t.replace(
      'let pw_status = api.net_user_set_password(name, password);',
      'let pw_status = status; /* 破坏：不尝试改密码 */',
    ),
    true,
  ),
);

// ⑧ Users 组查不到时阻断
results.push(
  scenario(
    '⑧ Users 组查不到时阻断建账号',
    (t) => t.replace(
      `    let group = match api.lookup_name_for_sid(SID_USERS) {
        Ok(g) => g,
        Err(_) => {
            /* 查不到 Users 的本地化名 → 跳过（不阻断，源码注释说"skipping"） */
            return;
        }
    };`,
      `    let group = match api.lookup_name_for_sid(SID_USERS) {
        Ok(g) => g,
        Err(_) => {
            /* 破坏：查不到就 panic，以便测试捕获 */
            panic!("lookup failed");
        }
    };`,
    ),
    true,
  ),
);

// ⑨ 无害改动
results.push(
  scenario(
    '⑨ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! I1：', '//! I1（注释改了）：'),
    false,
  ),
);

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('8 个破坏全部断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个安全属性都有测试能捕获其回归。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
