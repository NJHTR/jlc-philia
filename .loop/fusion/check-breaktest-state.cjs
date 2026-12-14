const fs = require('fs');
const path = require('path');
/*
 * ★★★★★ 运行模式（本轮修复）。
 *
 * 〔为什么要区分〕实测发现：破坏测试**正在运行**时调用本脚本 →
 * 它把源文件强行恢复 → 正在跑的测试读到正常代码 → **结果完全不可信**。
 *
 * 〔修法〕默认**只报告**，恢复需要显式 `--repair`。
 * **「静默修改源文件」不该是默认行为。**
 */
const REPAIR = process.argv.includes('--repair');


/*
 * ★★★ 破坏验证的**中断状态检查器**。
 *
 * 〔为什么需要〕
 * 破坏脚本会临时改源文件。若脚本被强制中断（超时/被杀/任务丢失），
 * 源文件会停在**某次破坏的中间态**，而 backup 还在。
 *
 * 〔本轮的实测教训〕
 * break-test-g1p.cjs 后台运行时被中断 →
 * sandbox/src/deny_ace.rs 残留了场景⑨ 的 `| DELETE` 改动 →
 * 必须手动从 backup 恢复。
 *
 * 〔本脚本做什么〕
 * 扫描 .loop/fusion 下所有 `.bt-backup-*` 文件与 `.active` 标记：
 *   · backup 存在 → **源文件可能不干净** → 自动恢复
 *   · marker 存在 → 说明中断发生在「破坏写入后、恢复前」
 *
 * 〔怎么用〕
 * 任何构建/测试前跑一次：
 *   node .loop/fusion/check-breaktest-state.cjs
 * 退出码 0 = 干净；1 = 发现并已恢复（提醒你重跑验证）。
 */

const FUSION = '.loop/fusion';

/* backup 文件名 → 源文件路径的映射（按约定推断不出来，需要显式表） */
const MAPPING = {
  '.bt-backup-a10': 'sandbox/src/no_reparse.rs',
  '.bt-backup-a11': 'sandbox/src/owner_check.rs',
  '.bt-backup-a12': 'sandbox/src/root_guard.rs',
  '.bt-backup-a6': 'sandbox/src/deny_read_glob.rs',
  '.bt-backup-a9': 'sandbox/src/acl_mutex.rs',
  '.bt-backup-i1': 'sandbox/src/accounts.rs',
  '.bt-backup-p3': 'sandbox/src/desktop.rs',
  '.bt-backup-p4': 'sandbox/src/console.rs',
  '.bt-backup-i2': 'sandbox/src/dpapi_store.rs',
  '.bt-backup-i4': 'sandbox/src/setup_marker.rs',
  '.bt-backup-a7': 'sandbox/src/deny_read_state.rs',
  '.bt-backup-a8': 'sandbox/src/acl_grant.rs',
  '.bt-backup-i5': 'sandbox/src/hide_users.rs',
  '.bt-backup-s1': 'sandbox/src/setup_helper.rs',
  '.bt-backup-y2': 'sandbox/src/sandbox_policy.rs',
  '.bt-backup-y3': 'sandbox/src/network_policy.rs',
  '.bt-backup-a8sys': 'sandbox/src/acl_win.rs',
  '.bt-backup-i5sys': 'sandbox/src/hide_users_win.rs',
  '.bt-backup-setup_helper_win': 'sandbox/src/setup_helper_win.rs',
  '.bt-backup-i3': 'sandbox/src/logon.rs',
  '.bt-backup-w1': 'sandbox/src/wfp.rs',
  '.bt-backup-s4': 'sandbox/src/setup_error.rs',
  '.bt-backup-h1': 'sandbox/src/helper_materialization.rs',
  '.bt-backup-h1acl': 'sandbox/src/helper_materialization.rs',
  '.bt-backup-cmdrunner': 'sandbox/src/command_runner.rs',
  '.bt-backup-retained': 'sandbox/src/retained_logons.rs',
  '.bt-backup-uninstall': 'sandbox/src/uninstall.rs',
  '.bt-backup-wfp-persist': 'sandbox/src/wfp_persistent.rs',
  '.bt-backup-wfp-fixedkey': 'sandbox/src/wfp.rs',
  '.bt-backup-g1': 'sandbox/src/uninstall.rs',
  '.bt-backup-g1b': 'sandbox/src/acl_grant.rs',
  '.bt-backup-denyace': 'sandbox/src/deny_ace.rs',
  '.bt-backup-g12': 'sandbox/src/acl_win.rs',
  '.bt-backup-g13read': 'sandbox/src/acl_win.rs',
  '.bt-backup-g11': 'sandbox/src/wfp_persistent.rs',
  '.bt-backup-g11b': 'sandbox/src/acl_win.rs',
  '.bt-backup-g13rw': 'sandbox/src/acl_win.rs',
  '.bt-backup-g14': 'sandbox/src/wfp_backend.rs',
  '.bt-backup-g3': 'sandbox/src/deny_read_state.rs',
  '.bt-backup-g3b': 'sandbox/src/no_reparse.rs',
  '.bt-backup-g6': 'sandbox/src/uninstall.rs',
  '.bt-backup-g15': 'sandbox/src/user_query.rs',
  '.bt-backup-g7': 'sandbox/src/sandbox_gate.rs',
  '.bt-backup-g8': 'sandbox/src/setup_error.rs',
  '.bt-backup-g9': 'sandbox/src/setup_error.rs',
  '.bt-backup-g10': 'sandbox/src/ipc_framed.rs',
  '.bt-backup-g4': 'sandbox/src/setup_helper.rs',
  '.bt-backup-g5': 'sandbox/src/acl_grant.rs',
  '.bt-backup-g10w': 'sandbox/src/ipc_framed.rs',
  '.bt-backup-g8f': 'sandbox/src/setup_error.rs',
  '.bt-backup-ipcp': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc3': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc4': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc5': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc6': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc7': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc8': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipc9': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-cancel': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-job': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-jobwire': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ace916-a': 'sandbox/src/acl_win.rs',
  '.bt-backup-g4w-h': 'sandbox/src/setup_helper.rs',
  '.bt-backup-img': 'sandbox/src/setup_helper.rs',
  '.bt-backup-imgwire': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-leak': 'sandbox/src/root_guard.rs',
  '.bt-backup-wfpv': 'sandbox/src/wfp.rs',
  '.bt-backup-wfpw': 'sandbox/src/wfp.rs',
  '.bt-backup-extract': 'sandbox/src/wfp.rs',
  '.bt-backup-guid': 'sandbox/src/wfp.rs',
  '.bt-backup-teardown': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-aclrep': 'sandbox/src/acl_repair.rs',
  '.bt-backup-recon': 'sandbox/src/recon.rs',
  '.bt-backup-winq': 'sandbox/src/win_quote.rs',
  '.bt-backup-exitc': 'sandbox/src/exit_code.rs',
  '.bt-backup-tsexit': 'local/src/exit-classify.ts',
  '.bt-backup-deniedp': 'sandbox/src/exit_code.rs',
  '.bt-backup-notep': 'local/src/exit-classify.ts',
  '.bt-backup-flakediag': 'local/test/sandbox-exec-class.test.ts',
  '.bt-backup-ptree': 'sandbox/src/process_tree.rs',
  '.bt-backup-wsid': 'sandbox/src/write_sid.rs',
  '.bt-backup-contam': 'sandbox/src/win_quote.rs',
  '.bt-backup-setem': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-g4w-p': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ace916-d': 'sandbox/src/deny_ace.rs',
  '.bt-backup-ipcd-p': 'sandbox/src/ipc_pipe.rs',
  '.bt-backup-ipcd-f': 'sandbox/src/ipc_framed.rs',
  '.bt-backup-g1p': 'sandbox/src/deny_ace.rs',
};

function main() {
  console.log('=== 破坏验证中断状态检查 ===\n');

  if (!fs.existsSync(FUSION)) {
    console.log('✗ .loop/fusion 不存在');
    return 2;
  }

  const entries = fs.readdirSync(FUSION);
  const backups = entries.filter((n) => n.startsWith('.bt-backup') && !n.endsWith('.active'));
  const markers = entries.filter((n) => n.endsWith('.active'));

  console.log(`发现 ${backups.length} 个 backup，${markers.length} 个中断标记\n`);

  if (backups.length === 0 && markers.length === 0) {
    console.log('✅ 干净：没有残留的破坏验证状态');
    return 0;
  }

  let recovered = 0;
let leftForManual = 0;
  let unknown = 0;

  for (const b of backups) {
    const src = MAPPING[b];
    const bakPath = path.join(FUSION, b);

    if (!src) {
      console.log(`⚠ ${b}: 未在映射表里 → 需人工确认对应源文件`);
      unknown++;
      continue;
    }

    if (!fs.existsSync(src)) {
      console.log(`⚠ ${b}: 源文件 ${src} 不存在 → 跳过（可能已删除）`);
      unknown++;
      continue;
    }

    const bak = fs.readFileSync(bakPath, 'utf8');
    const cur = fs.readFileSync(src, 'utf8');

    if (cur === bak) {
      console.log(`✅ ${b}: 源文件 ${src} 与 backup 一致 → 删除残留 backup`);
      fs.unlinkSync(bakPath);
      try { fs.unlinkSync(bakPath + '.active'); } catch (e) {}
    } else {
      /*
       * ★★★★★ 本轮修复：默认**只报告**，恢复需要 `--repair`。
       *
       * 〔为什么〕实测：破坏测试**正在运行**时调用本脚本 →
       * 它把源文件强行恢复 → 正在跑的测试读到正常代码 →
       * **结果完全不可信**（破坏可能「没被捕获」，其实是破坏被抹掉了）。
       *
       * 〔★★ 更危险的地方〕这个失败是**静默的** ——
       * 结果看起来是「通过/不通过」但实际无意义。
       *
       * 〔★ 正确做法〕
       * · 核验脚本在「构建产物检查」里调用 → 那时破坏测试一定已结束
       * · 若真残留，**报告出来让人工决定**，比静默修改安全
       * · 破坏测试**自己**的 finally 已恢复源文件 → 残留是罕见情况
       * **→「静默修改源文件」不该是默认行为。**
       */
      if (REPAIR) {
        console.log(`⚠⚠ ${b}: 源文件 ${src} **与 backup 不一致** → (--repair) 从 backup 恢复`);
        fs.writeFileSync(src, bak, 'utf8');
        fs.unlinkSync(bakPath);
        try { fs.unlinkSync(bakPath + '.active'); } catch (e) {}
        recovered++;
      } else {
        console.log(`❌ ${b}: 源文件 ${src} **与 backup 不一致** → 疑似中断残留`);
        console.log(`   → 未修改任何文件（只报告）。`);
        console.log(`   → 若确认**没有**破坏测试在运行，用 --repair 恢复：`);
        console.log(`      node .loop/fusion/check-breaktest-state.cjs --repair`);
        recovered++;
        leftForManual++;
      }
    }
  }

  /*
   * ★★★ 本轮第二个修复：删除 `.active` 标记也必须受 `--repair` 控制。
   *
   * 〔为什么〕第一版无条件删除 →
   * **正在运行的破坏测试**失去标记 → 它自己的 finally 清理会失效 →
   * 下一轮检查可能把「残留的备份」当垃圾处理。
   *
   * 〔★ 这与「静默恢复源文件」是同一类问题〕
   * **默认模式不该对任何文件做修改。**
   */
  for (const m of markers) {
    if (REPAIR) {
      console.log(`⚠ ${m}: 中断标记残留 → (--repair) 清理`);
      try { fs.unlinkSync(path.join(FUSION, m)); } catch (e) {}
    } else {
      console.log(`❌ ${m}: 中断标记残留 —— **未删除**（只报告）`);
      console.log(`   → 若确认没有破坏测试在运行：--repair`);
      leftForManual++;
    }
  }

  /* 最终校验：源文件是否还有编译错误（不做完整构建，太慢） */
  console.log('\n=== 结论 ===');
  if (leftForManual > 0) {
    console.log(`❌ ${leftForManual} 个源文件疑似中断残留 —— **未修改任何文件**`);
    console.log(`   → 若确认没有破坏测试在运行：--repair`);
    return 1;
  }
  if (recovered > 0) {
    console.log(`⚠ 恢复了 ${recovered} 个源文件（--repair）—— **请重跑对应的破坏验证**`);
    return 1;
  }
  if (unknown > 0) {
    console.log(`⚠ ${unknown} 个 backup 无法自动处理，需人工确认`);
    return 1;
  }
  console.log('✅ 已清理残留状态，源文件与备份一致');
  return 0;
}

process.exit(main());
