use super::PluginFailure;
use std::pin::Pin;
use tokio::io::{AsyncRead, AsyncWrite};

pub(super) type WorkerReader = Pin<Box<dyn AsyncRead + Send>>;
pub(super) type WorkerWriter = Pin<Box<dyn AsyncWrite + Send>>;
type Connection = (WorkerTransport, WorkerWriter, WorkerReader, WorkerReader);

pub(super) enum WorkerTransport {
    #[cfg(desktop)]
    Process(tokio::process::Child),
    #[cfg(all(unix, any(mobile, test)))]
    Embedded(embedded::ThreadWorker),
}

impl WorkerTransport {
    #[cfg(desktop)]
    pub(super) fn spawn() -> Result<Connection, PluginFailure> {
        let executable = std::env::current_exe()
            .map_err(|_| PluginFailure::new("internal", "无法定位插件运行程序"))?;
        Self::spawn_executable(&executable)
    }

    #[cfg(desktop)]
    pub(super) fn spawn_executable(
        executable: &std::path::Path,
    ) -> Result<Connection, PluginFailure> {
        use std::process::Stdio;
        use tokio::process::Command;

        let mut command = Command::new(executable);
        let work_dir = crate::testbed::temp_dir().unwrap_or_else(std::env::temp_dir);
        command
            .arg(WORKER_ARG)
            .env_clear()
            .env(
                super::native_codec::ENV_MODE,
                super::native_codec::mode_env_value(super::native_codec::host_mode()),
            )
            .current_dir(work_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW

        let mut child = command
            .spawn()
            .map_err(|_| PluginFailure::new("internal", "无法启动插件进程"))?;
        let input = child.stdin.take().ok_or_else(PluginFailure::protocol)?;
        let output = child.stdout.take().ok_or_else(PluginFailure::protocol)?;
        let logs = child.stderr.take().ok_or_else(PluginFailure::protocol)?;
        Ok((
            Self::Process(child),
            Box::pin(input),
            Box::pin(output),
            Box::pin(logs),
        ))
    }

    #[cfg(mobile)]
    pub(super) fn spawn() -> Result<Connection, PluginFailure> {
        Self::spawn_embedded()
    }

    #[cfg(all(unix, any(mobile, test)))]
    pub(super) fn spawn_embedded() -> Result<Connection, PluginFailure> {
        let (worker, stream, logs) = embedded::ThreadWorker::spawn()
            .map_err(|_| PluginFailure::new("internal", "无法启动插件执行线程"))?;
        let (output, input) = stream.into_split();
        Ok((
            Self::Embedded(worker),
            Box::pin(input),
            Box::pin(output),
            Box::pin(logs),
        ))
    }

    pub(super) async fn wait(&mut self) {
        match self {
            #[cfg(desktop)]
            Self::Process(child) => {
                let _ = child.wait().await;
            }
            #[cfg(all(unix, any(mobile, test)))]
            Self::Embedded(worker) => worker.wait().await,
        }
    }

    pub(super) async fn stop(&mut self) {
        match self {
            #[cfg(desktop)]
            Self::Process(child) => {
                let _ = child.kill().await;
            }
            #[cfg(all(unix, any(mobile, test)))]
            Self::Embedded(worker) => worker.cancel(),
        }
    }
}

#[cfg(desktop)]
pub(super) const WORKER_ARG: &str = "--bilimusic-plugin-worker";

#[cfg(all(unix, any(mobile, test)))]
mod embedded {
    use super::super::worker;
    use std::{
        io,
        net::Shutdown,
        os::unix::net::UnixStream,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        thread,
    };
    use tokio::sync::oneshot;

    pub(in crate::plugin_runtime) struct ThreadWorker {
        control: UnixStream,
        log_control: UnixStream,
        cancelled: Arc<AtomicBool>,
        done: oneshot::Receiver<()>,
    }

    impl ThreadWorker {
        pub(super) fn spawn() -> io::Result<(Self, tokio::net::UnixStream, tokio::net::UnixStream)>
        {
            let (host, worker_stream) = UnixStream::pair()?;
            let (log_host, worker_logs) = UnixStream::pair()?;
            let control = host.try_clone()?;
            let log_control = log_host.try_clone()?;
            host.set_nonblocking(true)?;
            log_host.set_nonblocking(true)?;
            let host = tokio::net::UnixStream::from_std(host)?;
            let log_host = tokio::net::UnixStream::from_std(log_host)?;
            let input = worker_stream.try_clone()?;
            let cancelled = Arc::new(AtomicBool::new(false));
            let cancellation = Arc::clone(&cancelled);
            let (finish, done) = oneshot::channel();
            thread::Builder::new()
                .name("bilimusic-plugin".into())
                .spawn(move || {
                    let _ =
                        worker::run_cancellable(input, worker_stream, worker_logs, cancellation);
                    let _ = finish.send(());
                })?;
            Ok((
                Self {
                    control,
                    log_control,
                    cancelled,
                    done,
                },
                host,
                log_host,
            ))
        }

        pub(super) async fn wait(&mut self) {
            let _ = (&mut self.done).await;
        }

        pub(super) fn cancel(&self) {
            self.cancelled.store(true, Ordering::Release);
            let _ = self.control.shutdown(Shutdown::Both);
            let _ = self.log_control.shutdown(Shutdown::Both);
        }
    }

    impl Drop for ThreadWorker {
        fn drop(&mut self) {
            self.cancel();
        }
    }
}

#[cfg(all(unix, test))]
mod tests {
    use super::super::protocol::{self, API_VERSION, HostFrame, WorkerFrame};
    use super::WorkerTransport;
    use serde_json::json;
    use std::time::Duration;

    #[tokio::test]
    async fn isolated_interpreter_transport_interrupts_without_stopping_other_workers() {
        let (mut stuck, mut stuck_input, _, _) = WorkerTransport::spawn_embedded().unwrap();
        protocol::write_async(
            &mut stuck_input,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: "export function activate() { while (true) {} }".into(),
                activation: json!({}),
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        )
        .await
        .unwrap();
        let (mut independent, mut input, mut output, _) =
            WorkerTransport::spawn_embedded().unwrap();
        protocol::write_async(
            &mut input,
            &HostFrame::Start {
                protocol: API_VERSION,
                source: "export function activate() { return typeof fetch }".into(),
                activation: json!({}),
                preparing: false,
                logging: false,
                inspect_hooks: false,
                eval: false,
            },
        )
        .await
        .unwrap();
        let frame = tokio::time::timeout(
            Duration::from_millis(500),
            protocol::read_async(&mut output),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(
            matches!(frame, Some(WorkerFrame::Ready {outcome: Ok(value), ..}) if value == "undefined")
        );
        stuck.stop().await;
        tokio::time::timeout(Duration::from_millis(500), stuck.wait())
            .await
            .unwrap();
        independent.stop().await;
        tokio::time::timeout(Duration::from_millis(500), independent.wait())
            .await
            .unwrap();
    }
}
