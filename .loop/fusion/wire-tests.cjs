const fs = require('fs');
const p = 'sandbox/src/ipc_pipe.rs';

const raw = fs.readFileSync(p, 'utf8');
const origSize = Buffer.byteLength(raw, 'utf8');
const crlfCount = (raw.match(/\r\n/g) || []).length;
const loneLf = (raw.match(/(?<!\r)\n/g) || []).length;
const useCrlf = crlfCount > loneLf;

let t = raw.replace(/\r\n/g, '\n');
const lines = t.split('\n');

const cfgIdx = lines.findIndex((l) => l.trim() === '#[cfg(test)]');
const modIdx = lines.findIndex((l, i) => i > cfgIdx && /^\s*mod tests \{/.test(l));
if (cfgIdx < 0 || modIdx < 0) { console.log('FAIL: tests module'); process.exit(1); }

let d = 0, te = modIdx;
for (let k = modIdx; k < lines.length; k++) {
  d += (lines[k].match(/\{/g) || []).length;
  d -= (lines[k].match(/\}/g) || []).length;
  if (d === 0 && k > modIdx) { te = k; break; }
}

const chunk = String.raw`

    /* ----------------------------------------------------------------
     * Job Object 接入 RealSpawner（第 71 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn real_spawner_job_is_opt_in() {
        /* Job 默认关闭（因 CreateProcessWithLogonW + CREATE_SUSPENDED 无法实测）。 */
        let s = RealSpawner::new("x.exe", "C:\\", HelperCredentials {
            username: "u".to_string(),
            password: "p".to_string(),
        });
        assert!(s.job.is_none(), "默认不该启用 Job（诚实标注：无法实测 CREATE_SUSPENDED）");
    }

    #[test]
    fn real_spawner_with_job_creates_a_job() {
        /* with_job 应真的创建 Job。 */
        let s = RealSpawner::new("x.exe", "C:\\", HelperCredentials {
            username: "u".to_string(),
            password: "p".to_string(),
        })
        .with_job()
        .expect("创建 Job 应成功");

        let job = s.job.as_ref().expect("应持有 Job");
        let pids = job.member_pids().expect("查询成员");
        assert_eq!(pids.len(), 0, "新 Job 应无成员");
    }

    #[test]
    fn real_spawner_terminate_with_job_kills_tree() {
        /*
         * ★★★★★ 接线验收：启用 Job 后，terminate 走 TerminateJobObject
         * 而不是 TerminateProcess —— 因此能杀掉**子进程**。
         *
         * 〔★★ 怎么造〕手动构造 RealSpawner 的内部状态：
         * 1. 建 Job
         * 2. CREATE_SUSPENDED 起 cmd.exe /c ping
         * 3. assign + resume
         * 4. 填进 RealSpawner（绕过 spawn_helper 需密码的限制）
         * 5. terminate() -> 成员列表应为空
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CREATE_SUSPENDED,
        };
        use windows::Win32::Foundation::CloseHandle;
        use std::os::windows::io::FromRawHandle;

        let job = JobObject::create_without_breakaway().expect("建 Job");

        let mut cmdline = to_wide("cmd.exe /c ping -n 30 127.0.0.1 >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：跳过）");
            return;
        }

        /* 加入 Job 后恢复 */
        job.assign_process(pi.hProcess).expect("加入 Job");
        unsafe { NtResumeProcess(pi.hProcess.0 as *mut std::ffi::c_void) };

        std::thread::sleep(std::time::Duration::from_millis(700));

        let before = job.member_pids().expect("查询成员");
        assert!(
            before.contains(&pi.dwProcessId),
            "Job 应包含 cmd 的 PID {}，实际 {before:?}",
            pi.dwProcessId
        );

        /* 手搓 RealSpawner：进程句柄 + Job */
        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
        let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };

        let mut spawner = RealSpawner {
            exe: "x".to_string(),
            cwd: "C:\\".to_string(),
            creds: HelperCredentials { username: .to_string(), password: String::new() },
            process: Some(process),
            thread: Some(thread),
            pid: pi.dwProcessId,
            job: Some(job),
        };

        /* ★ terminate 应走 Job -> 杀掉整棵树 */
        spawner.terminate(pi.dwProcessId).expect("terminate 应成功");

        std::thread::sleep(std::time::Duration::from_millis(500));

        /* 用 spawner 里仍持有的 job 检查 */
        let after = spawner.job.as_ref().unwrap().member_pids().expect("再查成员");
        assert_eq!(after.len(), 0, "Job 应杀掉所有成员，残留 {after:?}");
    }
`;

lines.splice(te, 0, ...chunk.split('\n'));
const u = lines.join('\n');

for (const m of ['pub fn orchestrate(', 'pub struct JobObject', '#[cfg(test)]', 'pub fn with_job']) {
  if (!u.includes(m)) { console.log('FAIL: 丢失 ' + m); process.exit(1); }
}

const finalText = useCrlf ? u.replace(/\n/g, '\r\n') : u;
const newSize = Buffer.byteLength(finalText, 'utf8');
if (newSize < origSize * 0.95) { console.log(`FAIL: ${newSize} < ${origSize}*0.95`); process.exit(1); }

fs.writeFileSync(p, finalText, 'utf8');
console.log('写入:', newSize, '字节（+', newSize - origSize, '）');
