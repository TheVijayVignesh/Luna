//! Brain process lifecycle: spawn, supervise, restart on exit.
//!
//! Phase 4.4 polish:
//!   - Capture stderr + stdout lines and forward them as
//!     `assistant://boot_log` Tauri events so the shell can display
//!     them in the boot overlay.
//!   - Watch for early exit (non-zero status within 5 s) and emit a
//!     `assistant://status` "error: ..." event.
//!   - On `stop_brain`, send SIGTERM first, wait 2 s, then SIGKILL
//!     so the Python interpreter has a chance to flush its logs.
//!
//! Phase 7 fix (ADR-035): the supervisor previously watched the brain
//! only for the first 5 seconds of its life, then returned — a brain
//! that exited ANY time after that left the shell orphaned with no
//! recovery (no wake word, no acknowledgment, no response). The
//! supervisor now supervises the brain for its ENTIRE lifetime and
//! restarts it on every exit, with exponential backoff so a crash loop
//! can't hot-spin. The restarted brain re-announces `BrainStatus(ready)`
//! itself, so the shell's FSM recovers automatically.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use once_cell::sync::OnceCell;
use tauri::{AppHandle, Emitter, Manager};

use crate::ipc::BrainIpc;

static CURRENT_PID: OnceLock<Mutex<Option<u32>>> = OnceLock::new();
static STOP: OnceLock<AtomicBool> = OnceLock::new();
static SOCKET: OnceCell<PathBuf> = OnceCell::new();

fn stop_flag() -> &'static AtomicBool {
    STOP.get_or_init(|| AtomicBool::new(false))
}

fn current_pid() -> Option<u32> {
    CURRENT_PID
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().copied())
}

fn set_current_pid(pid: Option<u32>) {
    if let Ok(mut guard) = CURRENT_PID.get_or_init(|| Mutex::new(None)).lock() {
        *guard = pid;
    }
}

/// Socket path the brain binds. Honoured by `ipc::BrainIpc::hello_blocking`.
pub fn ipc_socket_path() -> PathBuf {
    if let Some(p) = SOCKET.get() {
        return p.clone();
    }
    let path = std::env::var("ASSISTANT_IPC_SOCK")
        .ok()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp/assistant.sock"));
    let _ = SOCKET.set(path.clone());
    path
}

pub fn spawn_brain(app: AppHandle, _ipc: std::sync::Arc<BrainIpc>) {
    let _ = app.emit("assistant://status", "booting");
    let supervise_app = app.clone();
    if let Err(e) = thread::Builder::new()
        .name("brain-supervisor".to_string())
        .spawn(move || supervise_loop(supervise_app))
    {
        let _ = app.emit("assistant://status", format!("error: supervisor spawn failed: {e}"));
    }
}

/// Run the brain, restarting it on every exit until `stop_brain()`.
fn supervise_loop(app: AppHandle) {
    let mut backoff_ms: u64 = 250;
    loop {
        if stop_flag().load(Ordering::SeqCst) {
            break;
        }
        let mut child = match spawn_brain_child(&app) {
            Ok(child) => child,
            Err(e) => {
                let _ = app.emit(
                    "assistant://status",
                    format!("error: failed to spawn brain: {e}"),
                );
                thread::sleep(Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(15_000);
                continue;
            }
        };
        set_current_pid(Some(child.id()));
        let started = Instant::now();
        let status = wait_until_exit(&mut child, &app);
        set_current_pid(None);
        let _ = app.emit("assistant://status", &status);

        if stop_flag().load(Ordering::SeqCst) {
            break;
        }
        // A brain that ran for a healthy amount of time earns a reset to the
        // minimum backoff; a crash-loop backoff grows to at most 15 s.
        if started.elapsed() >= Duration::from_secs(10) {
            backoff_ms = 250;
        }
        thread::sleep(Duration::from_millis(backoff_ms));
        backoff_ms = (backoff_ms * 2).min(15_000);
    }
}

/// Spawn the brain process and start draining its stdout/stderr.
fn spawn_brain_child(app: &AppHandle) -> std::io::Result<Child> {
    let py = std::env::var("ASSISTANT_PYTHON").unwrap_or_else(|_| {
        let project_root = find_project_root();
        let venv_python = project_root
            .join("apps")
            .join("brain")
            .join(".venv")
            .join("bin")
            .join("python");
        if venv_python.exists() {
            venv_python.to_string_lossy().into_owned()
        } else {
            "python3".to_string()
        }
    });

    let mut cmd = Command::new(&py);
    cmd.arg("-m")
        .arg("assistant")
        .env("ASSISTANT_IPC_SOCK", ipc_socket_path())
        .env("PYTHONUNBUFFERED", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let py_msg = py.clone();
    let _ = app.emit(
        "assistant://boot_log",
        format!("spawning brain via {}", py_msg),
    );

    let mut child = cmd.spawn()?;
    let _ = app.emit("assistant://boot_log", format!("brain pid={}", child.id()));

    // Drain stdout/stderr so the kernel pipe buffer doesn't fill up and
    // stall the brain's logging.
    if let Some(stdout) = child.stdout.take() {
        let app_out = app.clone();
        thread::spawn(move || drain_pipe(stdout, "stdout", app_out));
    }
    if let Some(stderr) = child.stderr.take() {
        let app_err = app.clone();
        thread::spawn(move || drain_pipe(stderr, "stderr", app_err));
    }
    Ok(child)
}

/// Wait for the brain to exit. Emits "ready" once it survives the 5-second
/// early-exit window (so the shell can transition out of Disconnected), then
/// keeps waiting and returns a status message describing how it exited.
fn wait_until_exit(child: &mut Child, app: &AppHandle) -> String {
    let started = Instant::now();
    let grace = Duration::from_secs(5);
    let mut ready_emitted = false;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let elapsed = started.elapsed();
                return if !status.success() && elapsed < grace {
                    format!("error: brain exited within {elapsed:?} (status {status})")
                } else if !status.success() {
                    format!("brain exited (status {status})")
                } else {
                    "brain exited cleanly".to_string()
                };
            }
            Ok(None) => {
                if !ready_emitted && started.elapsed() > grace {
                    ready_emitted = true;
                    let _ = app.emit("assistant://status", "ready");
                }
                thread::sleep(Duration::from_millis(200));
            }
            Err(e) => {
                return format!("error: brain wait failed: {e}");
            }
        }
    }
}

fn drain_pipe<R: std::io::Read + Send + 'static>(
    reader: R,
    label: &'static str,
    app: AppHandle,
) {
    use std::io::{BufRead, BufReader};
    let buf = BufReader::new(reader);
    for line in buf.lines().flatten() {
        let _ = app.emit(
            "assistant://boot_log",
            format!("[brain:{label}] {line}"),
        );
    }
}

pub fn stop_brain() {
    // Ask the supervisor to stop restarting, then terminate the current
    // brain (SIGTERM, wait 2 s, then SIGKILL) so the Python interpreter
    // has a chance to flush its logs.
    stop_flag().store(true, Ordering::SeqCst);
    if let Some(pid) = current_pid() {
        try_graceful_shutdown(pid);
    }
}

fn try_graceful_shutdown(pid: u32) {
    // Best-effort SIGTERM via libc::kill on the brain pid.
    #[cfg(unix)]
    unsafe {
        libc_kill(pid as i32, SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if !pid_alive(pid) {
            return;
        }
        thread::sleep(Duration::from_millis(50));
    }
    #[cfg(unix)]
    unsafe {
        libc_kill(pid as i32, SIGKILL);
    }
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        unsafe { libc_kill(pid as i32, 0) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

#[cfg(unix)]
const SIGTERM: i32 = 15;

#[cfg(unix)]
const SIGKILL: i32 = 9;

#[cfg(unix)]
extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

#[cfg(unix)]
unsafe fn libc_kill(pid: i32, sig: i32) -> i32 {
    kill(pid, sig)
}

fn find_project_root() -> PathBuf {
    if let Ok(env) = std::env::var("ASSISTANT_ROOT") {
        return PathBuf::from(env);
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for candidate in [
        cwd.clone(),
        cwd.join(".."),
        cwd.join("../.."),
        cwd.join("../../.."),
    ] {
        if candidate.join("apps").join("brain").join("pyproject.toml").exists() {
            return candidate;
        }
    }
    cwd
}

/// Re-emit the "ready" status when the user brings the panel to the
/// front. Wired to the `tauri::RunEvent::Reopen` event in `main.rs`.
pub fn reannounce_ready(app: &AppHandle) {
    if let Some(_window) = app.get_webview_window("main") {
        let _ = app.emit("assistant://status", "ready");
    }
}
