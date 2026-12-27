#![cfg(desktop)]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
};

struct Worker(Child);

impl Worker {
    fn launch() -> (Self, ChildStdin, ChildStdout) {
        Self::launch_with(&[])
    }

    fn launch_with(env: &[(&str, &std::ffi::OsStr)]) -> (Self, ChildStdin, ChildStdout) {
        let mut command = Command::new(env!("CARGO_BIN_EXE_bilimusic-desktop"));
        command
            .arg("--bilimusic-plugin-worker")
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (key, value) in env {
            command.env(key, value);
        }
        let mut child = command.spawn().unwrap();
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        (Self(child), input, output)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn write_frame(writer: &mut impl Write, message: Value) {
    let bytes = serde_json::to_vec(&message).unwrap();
    writer
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .unwrap();
    writer.write_all(&bytes).unwrap();
    writer.flush().unwrap();
}

fn read_frame(reader: &mut impl Read) -> Value {
    let mut size = [0; 4];
    reader.read_exact(&mut size).unwrap();
    let size = u32::from_be_bytes(size) as usize;
    assert!((1..=64 * 1024).contains(&size));
    let mut payload = vec![0; size];
    reader.read_exact(&mut payload).unwrap();
    serde_json::from_slice(&payload).unwrap()
}

#[test]
fn real_app_worker_runs_code_and_exchanges_scoped_calls_over_pipes() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 2, "activation": {"reason": "command"},
            "source": "export function activate(sdk) { sdk.commands.bind('transform', async (args) => ({title: args.title.toUpperCase(), version: (await sdk.host.getInfo()).hostApiVersion})) }",
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":2,"outcome":{"Ok":null}})
    );
    write_frame(
        &mut input,
        json!({
            "type":"invoke", "id":1, "method":"command",
            "args":{"id":"transform", "args":{"title":"hello"}, "context":{"trigger":"menu"}}
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"call","id":1,"method":"host.getInfo","args":[],"invocation":1})
    );
    write_frame(
        &mut input,
        json!({"type":"complete","id":1,"outcome":{"Ok":{"hostApiVersion":1}}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"return","id":1,"outcome":{"Ok":{"title":"HELLO","version":1}}})
    );
}

#[test]
fn real_app_worker_reads_one_mebibyte_blob_through_sdk() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 2, "activation": {"reason": "command"},
            "source": r#"
                export function activate(sdk) {
                    sdk.commands.bind('read-big', async () => {
                        const bytes = await sdk.blob.read({readId: 'lease', offset: 0, length: 1048576});
                        let mismatched = 0;
                        for (let index = 0; index < bytes.length; index++) {
                            if (bytes[index] !== 0x24) mismatched++;
                        }
                        return {length: bytes.length, first: bytes[0], last: bytes[bytes.length - 1], mismatched};
                    });
                }
            "#,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":2,"outcome":{"Ok":null}})
    );
    write_frame(
        &mut input,
        json!({
            "type": "invoke", "id": 1, "method": "command",
            "args": {"id": "read-big", "args": null, "context": {"trigger": "menu"}}
        }),
    );
    let call = read_frame(&mut output);
    assert_eq!(call["type"], "call");
    assert_eq!(call["method"], "blob.read");
    assert_eq!(
        call["args"],
        json!([{"readId": "lease", "offset": 0, "length": 1048576}])
    );
    let encoded = STANDARD.encode(vec![0x24u8; 1024 * 1024]);
    write_frame(
        &mut input,
        json!({"type": "complete", "id": call["id"], "outcome": {"Ok": {"$bytes": encoded}}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({
            "type": "return", "id": 1,
            "outcome": {"Ok": {"length": 1048576, "first": 36, "last": 36, "mismatched": 0}}
        })
    );
}

#[test]
fn real_app_worker_interrupts_one_plugin_without_affecting_another() {
    let (_blocked, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type":"start", "protocol":2, "activation":{"reason":"event"},
            "source":"export function activate() { while (true) {} }"
        }),
    );
    let (_other, mut second_input, mut second_output) = Worker::launch();
    write_frame(
        &mut second_input,
        json!({
            "type":"start", "protocol":2, "activation":{"reason":"command"},
            "source":"export function activate() { return new TextDecoder().decode(new TextEncoder().encode('多端 🐈')) }"
        }),
    );
    assert_eq!(read_frame(&mut second_output)["outcome"]["Ok"], "多端 🐈");
    assert_eq!(read_frame(&mut output)["outcome"]["Err"]["code"], "timeout");
}

#[test]
fn real_app_worker_encodes_long_strings_into_a_subarray() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type":"start", "protocol":2, "activation":{"reason":"command"},
            "source": r#"
                export function activate() {
                    const text = 'a'.repeat(64) + '🐈';
                    const bytes = new Uint8Array(70).fill(255);
                    const target = bytes.subarray(1, 69);
                    const result = new TextEncoder().encodeInto(text, target);
                    return [result.read, result.written, bytes[0], bytes[69],
                        new TextDecoder().decode(target) === text];
                }
            "#
        }),
    );
    assert_eq!(
        read_frame(&mut output)["outcome"]["Ok"],
        json!([66, 68, 255, 255, true])
    );
}

#[test]
fn real_app_worker_prepares_storage_without_activating_or_entering_live_mode() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start",
            "protocol": 2,
            "preparing": true,
            "activation": {"previousVersion": "1.0.0", "version": "1.1.0"},
            "source": r#"
                export function activate() { throw new Error('should run only after activation') }
                export async function migrateStorage(sdk, context) {
                    if (sdk.http || sdk.player || sdk.accounts) throw new Error('unexpected access')
                    await sdk.storage.commit({set: {version: context.version}});
                }
            "#,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"call","id":1,"method":"storage.commit","args":[{"set":{"version":"1.1.0"}}]})
    );
    write_frame(
        &mut input,
        json!({"type":"complete","id":1,"outcome":{"Ok":"staged-revision"}}),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":2,"outcome":{"Ok":null}})
    );
    drop(input);
    assert_eq!(output.read(&mut [0_u8; 1]).unwrap(), 0);
}

#[tokio::test]
async fn real_desktop_worker_single_timeout_keeps_runtime_alive_for_queued_and_later_calls() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::Duration,
    };

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('slow', async () => {
                await sdk.host.getInfo();
                return 'slow-done';
            });
            sdk.commands.bind('fast', async () => {
                const appearance = await sdk.workspace.getAppearance();
                return `fast:${appearance.theme}`;
            });
        }
    "#;

    let (slow_started_tx, mut slow_started_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let slow_cancelled = Arc::new(AtomicBool::new(false));
    let slow_completed = Arc::new(AtomicBool::new(false));
    let host: HostCallback = {
        let slow_cancelled = Arc::clone(&slow_cancelled);
        let slow_completed = Arc::clone(&slow_completed);
        Arc::new(move |mut call: PluginCall| {
            let slow_started_tx = slow_started_tx.clone();
            let slow_cancelled = Arc::clone(&slow_cancelled);
            let slow_completed = Arc::clone(&slow_completed);
            Box::pin(async move {
                match call.method.as_str() {
                    "host.getInfo" => {
                        struct CancelDrop {
                            signal: tokio::sync::watch::Receiver<bool>,
                            flag: Arc<AtomicBool>,
                        }
                        impl Drop for CancelDrop {
                            fn drop(&mut self) {
                                if *self.signal.borrow() {
                                    self.flag.store(true, Ordering::SeqCst);
                                }
                            }
                        }
                        let _guard = CancelDrop {
                            signal: call.cancelled.clone(),
                            flag: slow_cancelled,
                        };
                        let _ = slow_started_tx.send(());
                        tokio::select! {
                            _ = call.cancelled.changed() => {
                                Err(PluginFailure::new("cancelled", "downstream cancelled"))
                            }
                            _ = tokio::time::sleep(Duration::from_millis(600)) => {
                                slow_completed.store(true, Ordering::SeqCst);
                                Ok(json!({"platform": "test"}))
                            }
                        }
                    }
                    "workspace.getAppearance" => Ok(json!({"theme": "dark"})),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = PluginRuntime::start_with_executable(
        Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
        SOURCE.into(),
        json!({"reason": "command"}),
        host,
    )
    .await
    .unwrap();

    let slow_deadline = tokio::time::Instant::now() + Duration::from_millis(200);
    let mut call_a = Box::pin(runtime.invoke_with_budget(
        "command",
        json!({"id": "slow", "args": null, "context": {"trigger": "menu"}}),
        Some(slow_deadline),
        Some("req-slow-a".into()),
    ));
    tokio::select! {
        result = &mut call_a => panic!("call A finished before starting host call: {result:?}"),
        started = slow_started_rx.recv() => assert!(started.is_some()),
    }

    tokio::time::sleep(Duration::from_millis(60)).await;
    let call_b = runtime.invoke(
        "command",
        json!({"id": "fast", "args": null, "context": {"trigger": "menu"}}),
    );

    let (result_a, result_b) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(call_a, call_b)
    })
    .await
    .unwrap();

    assert_eq!(result_a.unwrap_err().code, "timeout");
    assert!(slow_cancelled.load(Ordering::SeqCst));
    assert!(!slow_completed.load(Ordering::SeqCst));
    assert_eq!(result_b.unwrap(), json!("fast:dark"));
    assert!(runtime.is_running());

    let result_c = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "fast", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result_c, json!("fast:dark"));

    runtime.stop();
    runtime.closed().await;
}

#[tokio::test]
async fn real_desktop_worker_self_play_list_completes_before_reentrant_extension_browse_and_resolve()
 {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc, Mutex, OnceLock,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };

    const SOURCE: &str = r#"
        export function activate(sdk) {
            let browseCalls = 0;
            let resolveCalls = 0;
            sdk.extensions.provide({ contract: 'bilimusic.content.browse', version: 1 }, async ({ method, input }) => {
                if (method !== 'browse') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
                browseCalls++;
                return {
                    directory: input.directory,
                    listRevision: 'r1',
                    reread: true,
                    total: 1,
                    items: [{ sourceEntryId: 'entry-37', title: 'Entry 37', artists: ['Artist'], playback: { kind: 'resolve', resolver: 'find' } }]
                };
            });
            sdk.extensions.provide({ contract: 'bilimusic.content.resolve', version: 1 }, async ({ method, input }) => {
                if (method !== 'resolve') throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
                resolveCalls++;
                return { kind: 'source', source: { provider: 'bilibili', videoId: 'BV1SELF00001', partId: '1' } };
            });
            sdk.commands.bind('play-self', async () => {
                const request = { snapshot: 'rank', sourceEntryId: 'entry-37' };
                const [first, second] = await Promise.all([
                    sdk.player.playList(request),
                    sdk.player.playList(request)
                ]);
                return { first, second };
            });
            sdk.commands.bind('counts', async () => ({ browseCalls, resolveCalls }));
        }
    "#;

    let play_calls = Arc::new(AtomicUsize::new(0));
    let runtime_slot: Arc<OnceLock<Arc<PluginRuntime>>> = Arc::new(OnceLock::new());
    let (command_done_tx, command_done_rx) = tokio::sync::oneshot::channel::<()>();
    let command_done_rx = Arc::new(Mutex::new(Some(command_done_rx)));
    let (post_done_tx, mut post_done_rx) = tokio::sync::mpsc::unbounded_channel::<(
        Result<Value, PluginFailure>,
        Result<Value, PluginFailure>,
    )>();
    let host: HostCallback = {
        let play_calls = Arc::clone(&play_calls);
        let runtime_slot = Arc::clone(&runtime_slot);
        let command_done_rx = Arc::clone(&command_done_rx);
        let post_done_tx = post_done_tx.clone();
        Arc::new(move |call: PluginCall| {
            let play_calls = Arc::clone(&play_calls);
            let runtime_slot = Arc::clone(&runtime_slot);
            let command_done_rx = Arc::clone(&command_done_rx);
            let post_done_tx = post_done_tx.clone();
            Box::pin(async move {
                match call.method.as_str() {
                    "player.playList" => {
                        let request = call.args.first().and_then(Value::as_object);
                        let snapshot = request
                            .and_then(|value| value.get("snapshot"))
                            .and_then(Value::as_str);
                        let source = request
                            .and_then(|value| value.get("sourceEntryId"))
                            .and_then(Value::as_str);
                        if snapshot != Some("rank") || source != Some("entry-37") {
                            return Err(PluginFailure::new(
                                "invalid_argument",
                                "unexpected playList request",
                            ));
                        }
                        let received = play_calls.fetch_add(1, Ordering::SeqCst) + 1;
                        if received == 1 {
                            let receiver =
                                command_done_rx.lock().expect("completion receiver").take();
                            if let Some(receiver) = receiver {
                                tokio::spawn(async move {
                                    let _ = receiver.await;
                                    let Some(runtime) = runtime_slot.get().cloned() else {
                                        let missing = || {
                                            PluginFailure::new(
                                                "internal",
                                                "plugin runtime unavailable",
                                            )
                                        };
                                        let _ = post_done_tx.send((Err(missing()), Err(missing())));
                                        return;
                                    };
                                    let browse = runtime.invoke(
                                        "extension",
                                        json!({
                                            "contract": "bilimusic.content.browse",
                                            "version": 1,
                                            "method": "browse",
                                            "input": {"directory": "rank"}
                                        }),
                                    );
                                    let resolve = runtime.invoke(
                                        "extension",
                                        json!({
                                            "contract": "bilimusic.content.resolve",
                                            "version": 1,
                                            "method": "resolve",
                                            "input": {"sourceEntryId": "entry-37"}
                                        }),
                                    );
                                    let (browse, resolve) = tokio::join!(browse, resolve);
                                    let _ = post_done_tx.send((browse, resolve));
                                });
                            }
                        }
                        Ok(json!({
                            "queueId": "q-self",
                            "revision": "q-self/1",
                            "current": "entry-37"
                        }))
                    }
                    "$register" | "$unregister" | "$subscribe" | "$unsubscribe" => Ok(Value::Null),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = Arc::new(
        PluginRuntime::start_with_executable(
            Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
            SOURCE.into(),
            json!({"reason": "command"}),
            host,
        )
        .await
        .unwrap(),
    );
    assert!(runtime_slot.set(Arc::clone(&runtime)).is_ok());

    let command = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "play-self", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .expect("sdk.player.playList must not self-deadlock")
    .expect("play-self command failed");
    assert_eq!(command["first"]["queueId"], json!("q-self"));
    assert_eq!(command["second"]["queueId"], json!("q-self"));
    assert_eq!(command["first"]["revision"], json!("q-self/1"));
    assert_eq!(command["first"]["current"], json!("entry-37"));
    assert_eq!(command["second"]["revision"], json!("q-self/1"));
    assert_eq!(command["second"]["current"], json!("entry-37"));
    command_done_tx
        .send(())
        .expect("command completion receiver must be alive");

    let (browse, resolve) = tokio::time::timeout(Duration::from_secs(2), post_done_rx.recv())
        .await
        .expect("post-complete extension calls must not self-deadlock")
        .expect("post-complete task did not report");
    let browse = browse.expect("reentrant browse failed");
    let resolve = resolve.expect("reentrant resolve failed");
    assert_eq!(browse["directory"], json!("rank"));
    assert_eq!(browse["items"][0]["sourceEntryId"], json!("entry-37"));
    assert_eq!(resolve["kind"], json!("source"));
    assert_eq!(resolve["source"]["videoId"], json!("BV1SELF00001"));

    let counts = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "counts", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .expect("counts command must not self-deadlock")
    .expect("counts command failed");
    assert_eq!(counts, json!({"browseCalls": 1, "resolveCalls": 1}));
    assert_eq!(play_calls.load(Ordering::SeqCst), 2);
    assert!(runtime.is_running());

    runtime.stop();
    runtime.closed().await;
}

#[tokio::test]
async fn real_desktop_worker_reclaims_unrecoverable_hung_invocation_after_timeout() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginFailure, PluginRuntime};
    use std::{path::Path, sync::Arc, time::Duration};

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('hang', () => {
                while (true) {}
            });
        }
    "#;

    let host: HostCallback = Arc::new(move |_| {
        Box::pin(async { Err(PluginFailure::new("unsupported", "unexpected host call")) })
    });

    let runtime = PluginRuntime::start_with_executable(
        Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
        SOURCE.into(),
        json!({"reason": "command"}),
        host,
    )
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_millis(120);
    let error = tokio::time::timeout(
        Duration::from_secs(3),
        runtime.invoke_with_budget(
            "command",
            json!({"id": "hang", "args": null, "context": {"trigger": "menu"}}),
            Some(deadline),
            Some("req-hang".into()),
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, "timeout");

    tokio::time::timeout(Duration::from_secs(2), runtime.closed())
        .await
        .unwrap();
    assert!(!runtime.is_running());
}

#[test]
fn real_app_worker_async_cancel_rejects_pending_host_call_and_keeps_instance() {
    let (_worker, mut input, mut output) = Worker::launch();
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 2, "activation": {"reason": "command"},
            "source": r#"
                export function activate(sdk) {
                    sdk.commands.bind('wait', async () => {
                        try {
                            await sdk.host.getInfo();
                            return 'completed';
                        } catch (error) {
                            return `caught:${error.code}`;
                        }
                    });
                    sdk.commands.bind('after', async () => 'still-alive');
                }
            "#,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":2,"outcome":{"Ok":null}})
    );
    write_frame(
        &mut input,
        json!({
            "type": "invoke", "id": 1, "method": "command",
            "args": {"id": "wait", "args": null, "context": {"trigger": "menu"}}
        }),
    );
    let call = read_frame(&mut output);
    assert_eq!(call["type"], "call");
    assert_eq!(call["method"], "host.getInfo");
    let host_call = call["id"].clone();
    write_frame(
        &mut input,
        json!({"type": "cancel", "id": 1, "reason": "cancelled"}),
    );
    let cancelled = read_frame(&mut output);
    assert_eq!(cancelled["type"], "cancel");
    assert_eq!(cancelled["id"], host_call);
    let returned = read_frame(&mut output);
    assert_eq!(returned["type"], "return");
    assert_eq!(returned["id"], 1);
    assert_eq!(returned["outcome"]["Err"]["code"], "cancelled");
    // Duplicate and unknown cancellations are ignored while the instance stays up.
    write_frame(
        &mut input,
        json!({"type": "cancel", "id": 1, "reason": "timeout"}),
    );
    write_frame(
        &mut input,
        json!({"type": "cancel", "id": 99, "reason": "timeout"}),
    );
    write_frame(
        &mut input,
        json!({
            "type": "invoke", "id": 2, "method": "command",
            "args": {"id": "after", "args": null, "context": {"trigger": "menu"}}
        }),
    );
    let after = read_frame(&mut output);
    assert_eq!(
        after,
        json!({"type":"return","id":2,"outcome":{"Ok":"still-alive"}})
    );
}

#[tokio::test]
async fn real_desktop_worker_caller_cancel_cancels_active_host_call_and_keeps_runtime() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::Duration,
    };

    const SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('wait', async () => {
                try {
                    await sdk.host.getInfo();
                    return 'completed';
                } catch (error) {
                    return `caught:${error.code}`;
                }
            });
            sdk.commands.bind('after', async () => 'still-alive');
        }
    "#;

    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
    let host_cancelled = Arc::new(AtomicBool::new(false));
    let host: HostCallback = {
        let host_cancelled = Arc::clone(&host_cancelled);
        Arc::new(move |call: PluginCall| {
            let started_tx = started_tx.clone();
            let host_cancelled = Arc::clone(&host_cancelled);
            Box::pin(async move {
                struct CancelDrop {
                    signal: tokio::sync::watch::Receiver<bool>,
                    flag: Arc<AtomicBool>,
                }
                impl Drop for CancelDrop {
                    fn drop(&mut self) {
                        if *self.signal.borrow() {
                            self.flag.store(true, Ordering::SeqCst);
                        }
                    }
                }
                let mut cancel_signal = call.cancelled.clone();
                let _cancel_drop = CancelDrop {
                    signal: cancel_signal.clone(),
                    flag: Arc::clone(&host_cancelled),
                };
                match call.method.as_str() {
                    "host.getInfo" => {
                        let _ = started_tx.send(());
                        let _ = cancel_signal.wait_for(|value| *value).await;
                        Err(PluginFailure::new("cancelled", "downstream cancelled"))
                    }
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = PluginRuntime::start_with_executable(
        Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
        SOURCE.into(),
        json!({"reason": "command"}),
        host,
    )
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut call = Box::pin(runtime.invoke_with_budget(
        "command",
        json!({"id": "wait", "args": null, "context": {"trigger": "menu"}}),
        Some(deadline),
        Some("req-cancel".into()),
    ));
    tokio::select! {
        result = &mut call => panic!("call finished before host call: {result:?}"),
        started = started_rx.recv() => assert!(started.is_some()),
    }
    drop(call);
    tokio::time::timeout(Duration::from_secs(2), async {
        while !host_cancelled.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let after = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.invoke(
            "command",
            json!({"id": "after", "args": null, "context": {"trigger": "menu"}}),
        ),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(after, json!("still-alive"));
    assert!(runtime.is_running());
    runtime.stop();
    runtime.closed().await;
}

#[test]
fn real_desktop_worker_uses_private_codec_mask_and_legacy_frames() {
    let source = r#"
        import {encodeSdkValue, decodeSdkValue} from '@bilimusic/plugin-sdk'
        if (typeof __bilimusicPrivateNativeCodec !== 'undefined') throw new Error('bridge visible')
        if (typeof __bilimusicPrivateSdkCodecMode !== 'undefined') throw new Error('sdk hook visible')
        if (typeof __bilimusicPrivateTextCodecMode !== 'undefined') throw new Error('text hook visible')
        function run() {
            const size = 1024 * 1024
            const bytes = new Uint8Array(size)
            for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 17 + 3) & 255
            const wire = encodeSdkValue(bytes)
            const decoded = decodeSdkValue(wire)
            let mismatch = 0
            for (let index = 0; index < decoded.length; index++) {
                if (decoded[index] !== bytes[index]) mismatch++
            }
            return {
                length: decoded.length,
                mismatch,
                text: new TextDecoder().decode(new TextEncoder().encode('多端 🐈\ud800')),
                compat: Array.from(decodeSdkValue({$bytes: 'AAB='})),
                encoded: wire.$bytes.length
            }
        }
        const startup = run()
        export function activate(sdk) {
            sdk.commands.bind('run', () => startup)
        }
    "#;
    let key = "BILIMUSIC_PLUGIN_NATIVE_CODEC";
    let mode = std::ffi::OsStr::new("text,base64");
    let (_worker, mut input, mut output) = Worker::launch_with(&[(key, mode)]);
    write_frame(
        &mut input,
        json!({
            "type": "start", "protocol": 2, "activation": {"reason": "command"},
            "source": source,
        }),
    );
    assert_eq!(
        read_frame(&mut output),
        json!({"type":"ready","protocol":2,"outcome":{"Ok":null}})
    );
    let result = json!({
        "length": 1024 * 1024,
        "mismatch": 0,
        "text": "多端 🐈\u{fffd}",
        "compat": [0, 0],
        "encoded": 1398104
    });
    for (id, frame) in [
        (
            1,
            json!({
                "type":"invoke", "id":1, "method":"command", "native_codec":3,
                "args":{"id":"run", "args":null, "context":{"trigger":"menu"}}
            }),
        ),
        (
            2,
            json!({
                "type":"invoke", "id":2, "method":"command",
                "args":{"id":"run", "args":null, "context":{"trigger":"menu"}}
            }),
        ),
        (
            3,
            json!({
                "type":"invoke", "id":3, "method":"command", "native_codec":1,
                "args":{"id":"run", "args":null, "context":{"trigger":"menu"}}
            }),
        ),
        (
            4,
            json!({
                "type":"invoke", "id":4, "method":"command", "native_codec":2,
                "args":{"id":"run", "args":null, "context":{"trigger":"menu"}}
            }),
        ),
    ] {
        write_frame(&mut input, frame);
        let response = read_frame(&mut output);
        assert_eq!(response["type"], "return", "{response}");
        assert_eq!(response["id"], id);
        assert_eq!(response["outcome"]["Ok"], result, "{response}");
    }
}

#[tokio::test]
async fn real_desktop_worker_standard_page_and_logic_share_call_ids_across_concurrent_jobs() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        time::Duration,
    };
    use tokio::sync::Notify;

    const LOGIC_SOURCE: &str = r#"
        export function activate(sdk) {
            sdk.commands.bind('logic-info', async () => {
                const info = await sdk.host.getInfo();
                return `logic:${info.platform}`;
            });
            sdk.commands.bind('logic-theme', async () => {
                const appearance = await sdk.workspace.getAppearance();
                return `logic:${appearance.theme}`;
            });
            sdk.commands.bind('alive', async () => 'still-alive');
        }
    "#;
    const PAGE_SOURCE: &str = r#"
        export default async function(page, initial) {
            const runtime = globalThis.__bilimusicStandardRuntime
            return async msg => {
                if (msg.kind === 'open') return initial
                if (msg.kind === 'event' && msg.action === 'info') {
                    const info = await runtime.request('host.getInfo', [])
                    return `page:${info.platform}`
                }
                if (msg.kind === 'event' && msg.action === 'appearance') {
                    const appearance = await runtime.request('workspace.getAppearance', [])
                    return `page:${appearance.theme}`
                }
                return null
            }
        }
    "#;

    fn command(id: &str) -> Value {
        json!({"id": id, "args": null, "context": {"trigger": "menu"}})
    }
    fn page_open() -> Value {
        json!({
            "page": "page-a",
            "entry": "code/view.js",
            "source": PAGE_SOURCE,
            "message": {"kind": "open", "value": "ready"}
        })
    }
    fn page_event(action: &str) -> Value {
        json!({
            "page": "page-a",
            "message": {
                "kind": "event",
                "page": "page-a",
                "revision": "1",
                "action": action,
                "event": "press"
            }
        })
    }

    let (started_tx, mut started_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let release = Arc::new(Notify::new());
    let saw_cancel = Arc::new(AtomicBool::new(false));
    let host: HostCallback = {
        let release = Arc::clone(&release);
        let saw_cancel = Arc::clone(&saw_cancel);
        Arc::new(move |mut call: PluginCall| {
            let started_tx = started_tx.clone();
            let release = Arc::clone(&release);
            let saw_cancel = Arc::clone(&saw_cancel);
            Box::pin(async move {
                let operation = call.operation.clone();
                if operation.starts_with("hold-") {
                    let _ = started_tx.send(operation.clone());
                    let cancelled = tokio::select! {
                        _ = call.cancelled.wait_for(|value| *value) => true,
                        _ = release.notified() => false,
                    };
                    if cancelled {
                        saw_cancel.store(true, Ordering::SeqCst);
                        return Err(PluginFailure::new("cancelled", "测试取消"));
                    }
                }
                match call.method.as_str() {
                    "host.getInfo" => Ok(json!({"platform": operation})),
                    "workspace.getAppearance" => Ok(json!({"theme": operation})),
                    "$register" | "$unregister" | "$subscribe" | "$unsubscribe" => Ok(Value::Null),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };

    let runtime = Arc::new(
        PluginRuntime::start_with_executable(
            Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
            LOGIC_SOURCE.into(),
            json!({"reason": "command"}),
            host,
        )
        .await
        .unwrap(),
    );

    // Logic entry capability first, then standard page capability: both
    // contexts must draw from the same monotonic call-id sequence.
    let logic_one = runtime
        .invoke_with_budget(
            "command",
            command("logic-info"),
            None,
            Some("logic-one".into()),
        )
        .await
        .expect("logic capability failed");
    assert_eq!(logic_one, json!("logic:logic-one"));
    let opened = runtime
        .invoke_page_with_budget(
            "$standard",
            page_open(),
            None,
            Some("open-page".into()),
            "page-a",
            true,
        )
        .await
        .expect("standard page open failed");
    assert_eq!(opened, json!("ready"));
    let page_two = runtime
        .invoke_page_with_budget(
            "$standard",
            page_event("appearance"),
            None,
            Some("page-two".into()),
            "page-a",
            false,
        )
        .await
        .expect("standard page capability failed");
    assert_eq!(page_two, json!("page:page-two"));
    // Reverse order: the original logic instance keeps executing commands and
    // each since call sees its own response, not the other context's.
    let logic_three = runtime
        .invoke_with_budget(
            "command",
            command("logic-info"),
            None,
            Some("logic-three".into()),
        )
        .await
        .expect("logic capability after page failed");
    assert_eq!(logic_three, json!("logic:logic-three"));
    let page_four = runtime
        .invoke_page_with_budget(
            "$standard",
            page_event("info"),
            None,
            Some("page-four".into()),
            "page-a",
            false,
        )
        .await
        .expect("standard page capability after logic failed");
    assert_eq!(page_four, json!("page:page-four"));
    let logic_five = runtime
        .invoke_with_budget(
            "command",
            command("logic-theme"),
            None,
            Some("logic-five".into()),
        )
        .await
        .expect("logic appearance call failed");
    assert_eq!(logic_five, json!("logic:logic-five"));
    assert!(
        runtime.is_running(),
        "runtime must stay alive across both call orders"
    );

    // Concurrent logic command and standard page job both await host calls.
    let logic_task = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .invoke_with_budget(
                    "command",
                    command("logic-info"),
                    None,
                    Some("hold-logic".into()),
                )
                .await
        }
    });
    let page_task = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .invoke_page_with_budget(
                    "$standard",
                    page_event("appearance"),
                    None,
                    Some("hold-page".into()),
                    "page-a",
                    false,
                )
                .await
        }
    });
    let mut concurrent = Vec::new();
    for _ in 0..2 {
        concurrent.push(
            tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
                .await
                .expect("concurrent host call did not start")
                .expect("client closed"),
        );
    }
    concurrent.sort();
    assert_eq!(concurrent, ["hold-logic", "hold-page"]);
    release.notify_waiters();
    let (logic_result, page_result) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(logic_task, page_task)
    })
    .await
    .expect("concurrent calls did not settle");
    assert_eq!(logic_result.unwrap().unwrap(), json!("logic:hold-logic"));
    assert_eq!(page_result.unwrap().unwrap(), json!("page:hold-page"));
    assert!(
        runtime.is_running(),
        "runtime must stay alive after concurrent calls"
    );

    // Cancelling one job's host call (page deadline) must not cancel the
    // other job's request or end the runtime.
    let logic_task = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .invoke_with_budget(
                    "command",
                    command("logic-info"),
                    None,
                    Some("hold-keep".into()),
                )
                .await
        }
    });
    let deadline = tokio::time::Instant::now() + Duration::from_millis(800);
    let page_task = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .invoke_page_with_budget(
                    "$standard",
                    page_event("appearance"),
                    Some(deadline),
                    Some("hold-cancel".into()),
                    "page-a",
                    false,
                )
                .await
        }
    });
    let mut concurrent = Vec::new();
    for _ in 0..2 {
        concurrent.push(
            tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
                .await
                .expect("cancel host call did not start")
                .expect("client closed"),
        );
    }
    concurrent.sort();
    assert_eq!(concurrent, ["hold-cancel", "hold-keep"]);
    let page_result = tokio::time::timeout(Duration::from_secs(3), page_task)
        .await
        .expect("timed out page did not settle")
        .unwrap();
    assert_eq!(page_result.unwrap_err().code, "timeout");
    release.notify_waiters();
    let logic_result = tokio::time::timeout(Duration::from_secs(3), logic_task)
        .await
        .expect("logic sibling did not settle")
        .unwrap()
        .expect("logic sibling failed");
    assert_eq!(logic_result, json!("logic:hold-keep"));
    assert!(
        runtime.is_running(),
        "runtime must stay alive after cancelling one job"
    );

    let alive = runtime
        .invoke("command", command("alive"))
        .await
        .expect("original instance stopped executing commands");
    assert_eq!(alive, json!("still-alive"));
    let page_after = runtime
        .invoke_page_with_budget(
            "$standard",
            page_event("info"),
            None,
            Some("page-after".into()),
            "page-a",
            false,
        )
        .await
        .expect("standard page stopped working");
    assert_eq!(page_after, json!("page:page-after"));
    assert!(runtime.is_running());

    runtime.stop();
    runtime.closed().await;
}

const TIMER_PAGE_SOURCE: &str = r#"
const timerState = globalThis.__timerState ??= {fired: 0, args: '', order: [], ids: {}}
setTimeout(() => {
    timerState.order.push('module')
    timerState.fired += 1
}, 0)
export default async function(page, initial) {
    const runtime = globalThis.__bilimusicStandardRuntime
    return async msg => {
        if (msg.kind === 'open') return initial
        switch (msg.action) {
            case 'schedule': {
                const label = String(msg.payload)
                const id = setTimeout((...args) => {
                    timerState.fired += 1
                    timerState.order.push(label)
                    timerState.args = args.join(',')
                }, msg.delay ?? 0, 'x', 2)
                return String(id)
            }
            case 'nested': {
                for (let n = 0; n < 6; n++) {
                    setTimeout(async () => {
                        await new Promise(resolve => setTimeout(resolve, 80))
                        const info = await runtime.request('host.getInfo', [])
                        timerState.order.push('nested-' + n + ':' + info.platform)
                    }, 0)
                }
                return true
            }
            case 'cancel-timer': {
                setTimeout(() => timerState.order.push('expired-job'), 500)
                await runtime.request('host.getInfo', [])
                return null
            }
            case 'probe': {
                try {
                    setTimeout(() => timerState.order.push('hidden'), 0)
                    return 'active'
                } catch (e) { return e.code }
            }
            case 'schedule-async': {
                const label = String(msg.payload)
                setTimeout(async () => {
                    const info = await runtime.request('host.getInfo', [])
                    timerState.fired += 1
                    timerState.order.push(`${label}:${info.platform}`)
                }, msg.delay ?? 0)
                return 'scheduled'
            }
            case 'clear': {
                clearTimeout(Number(msg.payload))
                clearTimeout(Number(msg.payload))
                clearTimeout(999999)
                return true
            }
            case 'chain': {
                const label = String(msg.payload)
                const gap = msg.delay ?? 0
                const step = remaining => {
                    setTimeout(() => {
                        timerState.fired += 1
                        timerState.order.push(`${label}:${remaining}`)
                        if (remaining > 1) step(remaining - 1)
                    }, gap)
                }
                step(2)
                return 'chained'
            }
            case 'count':
                return `${timerState.fired}:${timerState.args}:${timerState.order.join('|')}`
            case 'fill': {
                const count = Number(msg.payload)
                const ids = timerState.ids[page] ??= []
                let added = 0
                try {
                    for (let i = 0; i < count; i++) {
                        ids.push(setTimeout(() => {}, 15000))
                        added++
                    }
                } catch (error) {
                    return error.code || error.name
                }
                return `ok:${added}`
            }
            case 'clear-key': {
                const count = Number(msg.payload)
                const ids = timerState.ids[page] ?? []
                let cleared = 0
                while (cleared < count && ids.length) {
                    clearTimeout(ids.shift())
                    cleared++
                }
                return `ok:${cleared}`
            }
            case 'hold': {
                const info = await runtime.request('host.getInfo', [])
                return String(info.platform)
            }
            default:
                return null
        }
    }
}
"#;

const TIMER_LOGIC_SOURCE: &str = r#"
export function activate(sdk) {
    sdk.commands.bind('hold', async () => {
        const info = await sdk.host.getInfo()
        return info.platform
    })
}
"#;

#[tokio::test]
async fn real_desktop_worker_standard_page_timers_schedule_as_ordinary_jobs_and_cleanup() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{
        path::Path,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        time::Duration,
    };
    use tokio::sync::{Semaphore, mpsc};

    let (started_tx, mut started_rx) = mpsc::unbounded_channel::<String>();
    let release = Arc::new(Semaphore::new(0));
    let timer_host_calls = Arc::new(AtomicUsize::new(0));
    let host: HostCallback = {
        let release = Arc::clone(&release);
        let timer_host_calls = Arc::clone(&timer_host_calls);
        Arc::new(move |mut call: PluginCall| {
            let started_tx = started_tx.clone();
            let release = Arc::clone(&release);
            let timer_host_calls = Arc::clone(&timer_host_calls);
            Box::pin(async move {
                let operation = call.operation.clone();
                match call.method.as_str() {
                    "host.getInfo" => {
                        if operation.starts_with("hold-") {
                            let _ = started_tx.send(operation.clone());
                            tokio::select! {
                                _ = call.cancelled.wait_for(|value| *value) => {
                                    return Err(PluginFailure::new("cancelled", "测试取消"));
                                }
                                permit = release.acquire() => {
                                    if permit.is_err() {
                                        return Err(PluginFailure::new("cancelled", "测试取消"));
                                    }
                                }
                            }
                        } else if operation.starts_with("standard-timer:") {
                            timer_host_calls.fetch_add(1, Ordering::SeqCst);
                        }
                        Ok(json!({"platform": operation}))
                    }
                    "$register" | "$unregister" | "$subscribe" | "$unsubscribe" => Ok(Value::Null),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };
    let runtime = Arc::new(
        PluginRuntime::start_with_executable(
            Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
            TIMER_LOGIC_SOURCE.into(),
            json!({"reason": "command"}),
            host,
        )
        .await
        .unwrap(),
    );

    async fn open(runtime: &PluginRuntime, page: &str) {
        let opened = runtime
            .invoke_page_with_budget(
                "$standard",
                json!({
                    "page": page,
                    "entry": "code/view.js",
                    "source": TIMER_PAGE_SOURCE,
                    "message": {"kind": "open", "value": "ready"}
                }),
                None,
                None,
                page,
                true,
            )
            .await
            .expect("page open failed");
        assert_eq!(opened, json!("ready"));
    }
    async fn event(
        runtime: &PluginRuntime,
        page: &str,
        action: &str,
        payload: Value,
        delay: Option<u64>,
    ) -> Result<Value, PluginFailure> {
        let mut message = json!({"kind": "event", "action": action, "payload": payload});
        if let Some(delay) = delay {
            message["delay"] = json!(delay);
        }
        runtime
            .invoke_page_with_budget(
                "$standard",
                json!({"page": page, "message": message}),
                None,
                None,
                page,
                false,
            )
            .await
    }
    async fn count(runtime: &PluginRuntime, page: &str) -> String {
        event(runtime, page, "count", Value::Null, None)
            .await
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }
    async fn wait_count(
        runtime: &PluginRuntime,
        page: &str,
        timeout: Duration,
        check: impl Fn(&str) -> bool,
    ) -> String {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let value = count(runtime, page).await;
            if check(&value) {
                return value;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timer state did not reach expectation: {value}");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    fn fired(text: &str) -> u32 {
        text.split(':').next().unwrap().parse().unwrap()
    }

    open(&runtime, "page-a").await;
    // A module-top-level timer registers after page activation, before the
    // page handler finishes opening.
    let after_module = wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("module")
    })
    .await;
    assert_eq!(fired(&after_module), 1);

    // Callback arguments are forwarded and clearTimeout is idempotent.
    let cleared = event(&runtime, "page-a", "schedule", json!("cleared"), Some(60))
        .await
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    event(&runtime, "page-a", "clear", json!(cleared), None)
        .await
        .unwrap();
    event(&runtime, "page-a", "schedule", json!("kept"), Some(0))
        .await
        .unwrap();
    let after_kept = wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("kept")
    })
    .await;
    assert!(after_kept.contains("x,2"), "{after_kept}");
    tokio::time::sleep(Duration::from_millis(120)).await;
    let after_clear_wait = count(&runtime, "page-a").await;
    assert!(!after_clear_wait.contains("cleared"), "{after_clear_wait}");

    // A timer callback is scheduled as an ordinary page job, not behind a
    // blocked serial logic invocation.
    let logic_task = tokio::spawn({
        let runtime = Arc::clone(&runtime);
        async move {
            runtime
                .invoke_with_budget(
                    "command",
                    json!({"id": "hold", "args": null, "context": {"trigger": "menu"}}),
                    None,
                    Some("hold-logic".into()),
                )
                .await
        }
    });
    let started = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .expect("logic hold did not start")
        .expect("host channel closed");
    assert_eq!(started, "hold-logic");
    event(
        &runtime,
        "page-a",
        "schedule",
        json!("while-logic-held"),
        Some(0),
    )
    .await
    .unwrap();
    wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("while-logic-held")
    })
    .await;
    release.add_permits(1);
    let logic_result = tokio::time::timeout(Duration::from_secs(3), logic_task)
        .await
        .expect("logic hold did not settle")
        .unwrap()
        .expect("logic hold failed");
    assert_eq!(logic_result, json!("hold-logic"));

    // Async timer callbacks can use host capabilities within their timer job.
    event(
        &runtime,
        "page-a",
        "schedule-async",
        json!("async"),
        Some(0),
    )
    .await
    .unwrap();
    wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("async:standard-timer:page-a:")
    })
    .await;
    assert_eq!(timer_host_calls.load(Ordering::SeqCst), 1);

    // A callback may schedule the next link from its timer job, and timers
    // from different pages advance concurrently without blocking each other.
    open(&runtime, "page-b").await;
    event(&runtime, "page-a", "chain", json!("chain-a"), Some(25))
        .await
        .unwrap();
    event(&runtime, "page-b", "chain", json!("chain-b"), Some(10))
        .await
        .unwrap();
    let chained_a = wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("chain-a:2") && text.contains("chain-a:1")
    })
    .await;
    let chained_b = wait_count(&runtime, "page-b", Duration::from_secs(3), |text| {
        text.contains("chain-b:2") && text.contains("chain-b:1")
    })
    .await;
    assert!(
        chained_a.find("chain-a:2").unwrap() < chained_a.find("chain-a:1").unwrap(),
        "{chained_a}"
    );
    assert!(
        chained_b.find("chain-b:2").unwrap() < chained_b.find("chain-b:1").unwrap(),
        "{chained_b}"
    );

    // Suspending revokes pending callbacks; the suspended page cannot fire
    // them even after the delay passes.
    open(&runtime, "page-suspend").await;
    let before_suspend = fired(&count(&runtime, "page-a").await);
    event(
        &runtime,
        "page-suspend",
        "schedule",
        json!("suspended"),
        Some(80),
    )
    .await
    .unwrap();
    let suspended = runtime
        .invoke_page_with_budget(
            "$standard",
            json!({"page": "page-suspend", "message": {"kind": "suspend"}}),
            None,
            None,
            "page-suspend",
            true,
        )
        .await
        .expect("page suspend failed");
    assert_eq!(suspended, Value::Null);
    tokio::time::sleep(Duration::from_millis(180)).await;
    let after_suspend = count(&runtime, "page-a").await;
    assert!(!after_suspend.contains("suspended"), "{after_suspend}");
    assert_eq!(fired(&after_suspend), before_suspend);
    // Recovery sends state to a hidden page. Neither state nor a stale
    // event should implicitly resume timers.
    for kind in ["state", "event"] {
        let result = runtime
            .invoke_page_with_budget(
                "$standard",
                json!({"page":"page-suspend","message":{"kind":kind,"action":"probe"}}),
                None,
                None,
                "page-suspend",
                false,
            )
            .await
            .unwrap();
        assert_eq!(result, json!("stale_context"));
    }
    // Resuming reactivates the page so plugins can register fresh timers.
    runtime
        .invoke_page_with_budget(
            "$standard",
            json!({"page": "page-suspend", "message": {"kind": "resume"}}),
            None,
            None,
            "page-suspend",
            false,
        )
        .await
        .expect("page resume failed");
    event(
        &runtime,
        "page-suspend",
        "schedule",
        json!("resumed"),
        Some(0),
    )
    .await
    .unwrap();
    wait_count(&runtime, "page-a", Duration::from_secs(3), |text| {
        text.contains("resumed")
    })
    .await;

    // A cancelled job loses its own timers, not siblings on the same page.
    release.try_acquire().unwrap().forget();
    event(&runtime, "page-a", "schedule", json!("sibling"), Some(400))
        .await
        .unwrap();
    let cancelled = runtime
        .invoke_page_with_budget(
            "$standard",
            json!({"page":"page-a","message":{"kind":"event","action":"cancel-timer"}}),
            Some(tokio::time::Instant::now() + Duration::from_millis(150)),
            Some("hold-timer".into()),
            "page-a",
            false,
        )
        .await
        .unwrap_err();
    assert_eq!(cancelled.code, "timeout");
    assert_eq!(started_rx.try_recv().unwrap(), "hold-timer");
    tokio::time::sleep(Duration::from_millis(450)).await;
    let text = count(&runtime, "page-a").await;
    assert!(
        text.contains("sibling") && !text.contains("expired-job") && !text.contains("hidden"),
        "{text}"
    );

    // Fill all six ordinary slots with parents waiting on child timeouts.
    // Each continuation must still be able to round-trip a host capability.
    event(&runtime, "page-a", "nested", Value::Null, None)
        .await
        .unwrap();
    wait_count(&runtime, "page-b", Duration::from_secs(4), |text| {
        text.matches("nested-").count() == 6
    })
    .await;

    // Stopping the plugin synchronously revokes pending timers, so a due
    // callback never reaches host capabilities after stop.
    event(
        &runtime,
        "page-a",
        "schedule-async",
        json!("stopped"),
        Some(150),
    )
    .await
    .unwrap();
    runtime.stop();
    runtime.closed().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(timer_host_calls.load(Ordering::SeqCst), 7);
}

#[tokio::test]
async fn real_desktop_worker_standard_page_timers_enforce_quotas_and_wait_for_page_capacity() {
    use bilimusic_lib::plugin_runtime::{HostCallback, PluginCall, PluginFailure, PluginRuntime};
    use std::{path::Path, sync::Arc, time::Duration};
    use tokio::sync::{Semaphore, mpsc};

    let (started_tx, mut started_rx) = mpsc::unbounded_channel::<String>();
    let release = Arc::new(Semaphore::new(0));
    let host: HostCallback = {
        let release = Arc::clone(&release);
        Arc::new(move |mut call: PluginCall| {
            let started_tx = started_tx.clone();
            let release = Arc::clone(&release);
            Box::pin(async move {
                let operation = call.operation.clone();
                match call.method.as_str() {
                    "host.getInfo" => {
                        if operation.starts_with("hold-") {
                            let _ = started_tx.send(operation.clone());
                            tokio::select! {
                                _ = call.cancelled.wait_for(|value| *value) => {
                                    return Err(PluginFailure::new("cancelled", "测试取消"));
                                }
                                permit = release.acquire() => {
                                    if permit.is_err() {
                                        return Err(PluginFailure::new("cancelled", "测试取消"));
                                    }
                                }
                            }
                        }
                        Ok(json!({"platform": operation}))
                    }
                    "$register" | "$unregister" | "$subscribe" | "$unsubscribe" => Ok(Value::Null),
                    _ => Err(PluginFailure::new("unsupported", "unexpected host call")),
                }
            })
        })
    };
    let runtime = Arc::new(
        PluginRuntime::start_with_executable(
            Path::new(env!("CARGO_BIN_EXE_bilimusic-desktop")),
            TIMER_LOGIC_SOURCE.into(),
            json!({"reason": "command"}),
            host,
        )
        .await
        .unwrap(),
    );

    async fn open(runtime: &PluginRuntime, page: &str) {
        let opened = runtime
            .invoke_page_with_budget(
                "$standard",
                json!({
                    "page": page,
                    "entry": "code/view.js",
                    "source": TIMER_PAGE_SOURCE,
                    "message": {"kind": "open", "value": "ready"}
                }),
                None,
                None,
                page,
                true,
            )
            .await
            .expect("page open failed");
        assert_eq!(opened, json!("ready"));
    }
    async fn event(
        runtime: &PluginRuntime,
        page: &str,
        action: &str,
        payload: Value,
        delay: Option<u64>,
    ) -> Result<Value, PluginFailure> {
        let mut message = json!({"kind": "event", "action": action, "payload": payload});
        if let Some(delay) = delay {
            message["delay"] = json!(delay);
        }
        runtime
            .invoke_page_with_budget(
                "$standard",
                json!({"page": page, "message": message}),
                None,
                None,
                page,
                false,
            )
            .await
    }
    async fn count(runtime: &PluginRuntime, page: &str) -> String {
        event(runtime, page, "count", Value::Null, None)
            .await
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned()
    }
    async fn wait_count(
        runtime: &PluginRuntime,
        page: &str,
        timeout: Duration,
        check: impl Fn(&str) -> bool,
    ) -> String {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let value = count(runtime, page).await;
            if check(&value) {
                return value;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!("timer state did not reach expectation: {value}");
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    fn fired(text: &str) -> u32 {
        text.split(':').next().unwrap().parse().unwrap()
    }
    async fn close(runtime: &PluginRuntime, page: &str) {
        runtime
            .invoke_page_with_budget(
                "$standard",
                json!({"page": page, "message": {"kind": "close"}}),
                None,
                None,
                page,
                true,
            )
            .await
            .expect("page close failed");
    }

    // Per-page 16 and per-plugin 32 active timers; an over-quota call throws
    // limit_exceeded without registering a partial timer.
    open(&runtime, "quota-1").await;
    open(&runtime, "quota-2").await;
    open(&runtime, "quota-3").await;
    assert_eq!(
        event(&runtime, "quota-1", "fill", json!(16), None)
            .await
            .unwrap(),
        json!("ok:16")
    );
    assert_eq!(
        event(&runtime, "quota-1", "fill", json!(1), None)
            .await
            .unwrap(),
        json!("limit_exceeded")
    );
    assert_eq!(
        event(&runtime, "quota-2", "fill", json!(16), None)
            .await
            .unwrap(),
        json!("ok:16")
    );
    assert_eq!(
        event(&runtime, "quota-3", "fill", json!(1), None)
            .await
            .unwrap(),
        json!("limit_exceeded")
    );
    assert_eq!(
        event(&runtime, "quota-1", "clear-key", json!(1), None)
            .await
            .unwrap(),
        json!("ok:1")
    );
    assert_eq!(
        event(&runtime, "quota-3", "fill", json!(1), None)
            .await
            .unwrap(),
        json!("ok:1")
    );
    assert_eq!(
        event(&runtime, "quota-1", "fill", json!(1), None)
            .await
            .unwrap(),
        json!("limit_exceeded")
    );
    close(&runtime, "quota-1").await;
    close(&runtime, "quota-2").await;
    close(&runtime, "quota-3").await;

    // Fill five of the page's six ordinary slots, schedule a due timer, then
    // occupy the last slot. The due timer stays counted and waits until one
    // ordinary slot frees; it is not dropped or promoted to reserved slots.
    open(&runtime, "observer").await;
    open(&runtime, "timed").await;
    let baseline = fired(&count(&runtime, "observer").await);
    let mut holds = Vec::new();
    for index in 0..5 {
        let runtime = Arc::clone(&runtime);
        holds.push(tokio::spawn(async move {
            runtime
                .invoke_page_with_budget(
                    "$standard",
                    json!({"page": "timed", "message": {"kind": "event", "action": "hold", "payload": null}}),
                    None,
                    Some(format!("hold-page-{index}")),
                    "timed",
                    false,
                )
                .await
        }));
    }
    for _ in 0..5 {
        let started = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
            .await
            .expect("page hold did not start")
            .expect("host channel closed");
        assert!(started.starts_with("hold-page-"), "{started}");
    }
    event(
        &runtime,
        "timed",
        "schedule",
        json!("while-full"),
        Some(200),
    )
    .await
    .unwrap();
    {
        let runtime = Arc::clone(&runtime);
        holds.push(tokio::spawn(async move {
            runtime
                .invoke_page_with_budget(
                    "$standard",
                    json!({"page": "timed", "message": {"kind": "event", "action": "hold", "payload": null}}),
                    None,
                    Some("hold-page-5".into()),
                    "timed",
                    false,
                )
                .await
        }));
    }
    let started = tokio::time::timeout(Duration::from_secs(3), started_rx.recv())
        .await
        .expect("sixth page hold did not start")
        .expect("host channel closed");
    assert_eq!(started, "hold-page-5");
    tokio::time::sleep(Duration::from_millis(350)).await;
    let while_full = count(&runtime, "observer").await;
    assert_eq!(fired(&while_full), baseline, "{while_full}");
    assert!(!while_full.contains("while-full"), "{while_full}");

    // Releasing one ordinary slot dispatches the waiting due timer.
    release.add_permits(1);
    let after_release = wait_count(&runtime, "observer", Duration::from_secs(3), |text| {
        text.contains("while-full")
    })
    .await;
    assert_eq!(fired(&after_release), baseline + 1);
    release.add_permits(5);
    let settled = tokio::time::timeout(Duration::from_secs(5), async {
        let mut results = Vec::new();
        for handle in holds {
            results.push(handle.await.unwrap());
        }
        results
    })
    .await
    .expect("page holds did not settle");
    for result in settled {
        let value = result.expect("page hold failed");
        assert!(value.as_str().unwrap().starts_with("hold-page-"));
    }
    assert!(runtime.is_running());

    // Closing a page drops its pending timers immediately.
    let before_close = fired(&count(&runtime, "observer").await);
    event(
        &runtime,
        "timed",
        "schedule",
        json!("closed-page"),
        Some(60),
    )
    .await
    .unwrap();
    close(&runtime, "timed").await;
    tokio::time::sleep(Duration::from_millis(140)).await;
    let after_close = count(&runtime, "observer").await;
    assert!(!after_close.contains("closed-page"), "{after_close}");
    assert_eq!(fired(&after_close), before_close);

    runtime.stop();
    runtime.closed().await;
}
