const fs = require('fs');

/*
 * 把 inventory 归类成「功能域」。
 *
 * 〔为什么按功能域而不是按文件〕
 * 两家文件组织方式不同（codex 大文件，DSH 小包）。
 * 要对齐必须按**功能**，否则会拿 codex 的 setup.rs 去比 DSH 的 index.ts，毫无意义。
 */

const inv = JSON.parse(fs.readFileSync('.loop/fusion/inventory.json', 'utf8'));

/** 功能域 → 文件名关键词 */
const DOMAINS = [
  ['token     受限令牌构造', /token|create_restricted/i],
  ['identity  账号身份/登录', /identity|logon|account|users/i],
  ['acl       DACL 编辑与判定', /acl|workspace_acl|deny_read|permissions/i],
  ['setup     安装/配置下发', /setup|provision|marker|install/i],
  ['helper    helper 物化/启动', /helper|materializ|client|runner_client/i],
  ['spawn     进程创建/包装', /spawn|process|wrapper|exec|backends/i],
  ['job       进程树/Job', /job|pidtree|processes/i],
  ['wfp       网络过滤', /wfp|firewall|network/i],
  ['desktop   桌面/窗口站', /desktop/i],
  ['uninstall 卸载/清理', /uninstall|retained|principals/i],
  ['policy    策略模型', /policy|escalat|profiles/i],
  ['env       环境变量', /env|shell-env/i],
  ['fs        文件系统围栏', /fs_sandbox|fs-sandbox|no_follow/i],
  ['unified   统一执行', /unified_exec/i],
  ['other     其它', /.*/],
];

function classify(rel) {
  for (const [name, re] of DOMAINS) if (re.test(rel)) return name;
  return 'other     其它';
}

for (const proj of ['codex', 'dsh']) {
  console.log(`\n${'='.repeat(60)}`);
  console.log(proj.toUpperCase());
  console.log('='.repeat(60));

  const groups = new Map();
  for (const f of inv[proj]) {
    if (f.isTest) continue;
    const d = classify(f.file);
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(f);
  }

  for (const [d, files] of [...groups.entries()].sort((a, b) => {
    const la = a[1].reduce((x, y) => x + y.lines, 0);
    const lb = b[1].reduce((x, y) => x + y.lines, 0);
    return lb - la;
  })) {
    const total = files.reduce((a, x) => a + x.lines, 0);
    console.log(`\n【${d}】 ${total} 行 / ${files.length} 文件`);
    for (const f of files.sort((a, b) => b.lines - a.lines).slice(0, 8)) {
      console.log(`   ${String(f.lines).padStart(5)}  ${f.file}`);
    }
    if (files.length > 8) console.log(`   …还有 ${files.length - 8} 个`);
  }
}
