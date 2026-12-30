//! Evaluate the same pure ranking functions used by playlist import. No plugin
//! code, module loader, host calls, network or application globals enter this VM.
use super::error::CommandError;
use rquickjs::{Context, Function, Runtime};
use serde_json::Value;
use std::time::{Duration, Instant};

const BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/queue-ranker.js"));
const VALIDATION_BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/queue-validation.js"));
const TRACK_BUNDLE: &str = include_str!(concat!(env!("OUT_DIR"), "/queue-track.js"));
fn invalid() -> CommandError {
    CommandError::validation("无法识别播放来源")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Strategy {
    OnDemand,
    #[cfg(any(bm_portable, all(test, desktop)))]
    Transport,
    Full,
}

#[derive(Default)]
struct Loaded {
    full: bool,
    validation: bool,
    track: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Capability {
    Validation,
    Track,
    Scoring,
}

fn capability(input: &Value) -> Capability {
    match input.get("op").and_then(Value::as_str) {
        // Explicit match entries always continue to keyword scoring, so mount
        // the full ranker now instead of evaluating the lightweight validator
        // only to replace it on the next operation.
        Some("entry")
            if input
                .pointer("/entry/playback/kind")
                .and_then(Value::as_str)
                == Some("match") =>
        {
            Capability::Scoring
        }
        Some("entry" | "resolver") => Capability::Validation,
        Some("direct") => Capability::Track,
        _ => Capability::Scoring,
    }
}

type Job = (
    Value,
    tokio::sync::oneshot::Sender<Result<Value, CommandError>>,
);
fn worker_loop(queue: std::sync::mpsc::Receiver<Job>, strategy: Strategy) {
    while let Ok(first) = queue.recv() {
        let Ok(runtime) = Runtime::new() else { break };
        runtime.set_memory_limit(64 * 1024 * 1024);
        runtime.set_max_stack_size(1024 * 1024);
        let Ok(context) = Context::full(&runtime) else {
            break;
        };
        let mut loaded = Loaded::default();
        let mut job = first;
        loop {
            let (input, reply) = job;
            if !reply.is_closed() {
                // 仅为 Windows 调试测试留出余量，实际运行仍使用 3 秒预算。
                let budget = if cfg!(all(test, windows, debug_assertions)) {
                    Duration::from_secs(30)
                } else {
                    Duration::from_secs(3)
                };
                let end = Instant::now() + budget;
                runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() > end)));
                let result = context
                    .with(|ctx| -> rquickjs::Result<String> {
                        #[cfg(any(bm_portable, all(test, desktop)))]
                        if strategy == Strategy::Transport {
                            if !loaded.full {
                                ctx.eval::<(), _>(include_str!(concat!(
                                    env!("OUT_DIR"),
                                    "/desktop-policy.js"
                                )))?;
                                loaded.full = true;
                            }
                            let policy: Function = ctx.globals().get("desktopPolicy")?;
                            return policy.call((input.to_string(),));
                        }
                        let global = if strategy == Strategy::Full || loaded.full {
                            if !loaded.full {
                                ctx.eval::<(), _>(BUNDLE)?;
                                loaded.full = true;
                            }
                            "queueRank"
                        } else {
                            match capability(&input) {
                                Capability::Validation => {
                                    if !loaded.validation {
                                        ctx.eval::<(), _>(VALIDATION_BUNDLE)?;
                                        loaded.validation = true;
                                    }
                                    "queueRankValidation"
                                }
                                Capability::Track => {
                                    if !loaded.track {
                                        ctx.eval::<(), _>(TRACK_BUNDLE)?;
                                        loaded.track = true;
                                    }
                                    "queueRankTrack"
                                }
                                Capability::Scoring => {
                                    ctx.eval::<(), _>(BUNDLE)?;
                                    loaded.full = true;
                                    "queueRank"
                                }
                            }
                        };
                        let rank: Function = ctx.globals().get(global)?;
                        rank.call((input.to_string(),))
                    })
                    .map_err(|_| invalid())
                    .and_then(|body| serde_json::from_str(&body).map_err(|_| invalid()));
                let failed = result.is_err();
                let _ = reply.send(result);
                if failed {
                    break;
                }
            }
            // Keep only the channel after an idle interval. QuickJS never leaves
            // this thread and never shares a context with provider code.
            let Ok(next) = queue.recv_timeout(Duration::from_secs(30)) else {
                break;
            };
            job = next;
        }
    }
}

struct Worker {
    sender: std::sync::mpsc::SyncSender<Job>,
}

impl Worker {
    fn start(name: &'static str, strategy: Strategy) -> Result<Self, CommandError> {
        let (tx, rx) = std::sync::mpsc::sync_channel(4);
        std::thread::Builder::new()
            .name(name.into())
            .stack_size(4 * 1024 * 1024)
            .spawn(move || worker_loop(rx, strategy))
            .map(|_| Self { sender: tx })
            .map_err(|_| invalid())
    }

    async fn rank(&self, input: Value) -> Result<Value, CommandError> {
        let (reply, outcome) = tokio::sync::oneshot::channel();
        self.sender
            .try_send((input, reply))
            .map_err(|_| invalid())?;
        outcome.await.map_err(|_| invalid())?
    }
}

static WORKER: std::sync::OnceLock<Option<Worker>> = std::sync::OnceLock::new();

fn production_worker() -> Result<&'static Worker, CommandError> {
    WORKER
        .get_or_init(|| Worker::start("queue-ranking", Strategy::OnDemand).ok())
        .as_ref()
        .ok_or_else(invalid)
}

pub(super) async fn rank(input: Value) -> Result<Value, CommandError> {
    production_worker()?.rank(input).await
}

#[cfg(any(bm_portable, all(test, desktop)))]
pub(crate) async fn transport(input: Value) -> Result<Value, String> {
    static POLICY: std::sync::OnceLock<Option<Worker>> = std::sync::OnceLock::new();
    POLICY
        .get_or_init(|| Worker::start("desktop-policy", Strategy::Transport).ok())
        .as_ref()
        .ok_or("播放规则不可用")?
        .rank(input)
        .await
        .map_err(|_| "播放规则计算失败".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    #[cfg(desktop)]
    async fn desktop_policy_uses_the_shared_deck_and_resume() {
        let next = transport(
            json!({"action":"target","items":[{"id":"a"},{"id":"b"}],"current":"a","direction":1}),
        )
        .await
        .unwrap();
        assert_eq!(next["id"], "b");
        let p=transport(json!({"action":"play","position":50,"automaticResume":{"durationSeconds":90,"thresholdSeconds":100,"introSeconds":3,"enabled":true}})).await.unwrap();
        assert_eq!(p["position"], 3);
        let unknown = transport(json!({"action":"play","position":85,"automaticResume":{"durationSeconds":0,"thresholdSeconds":600,"collection":false,"enabled":true}})).await.unwrap();
        assert_eq!(unknown["position"], 0);
        let unknown_intro = transport(json!({"action":"play","position":85,"automaticResume":{"durationSeconds":0,"thresholdSeconds":600,"introSeconds":5,"collection":false,"enabled":true}})).await.unwrap();
        assert_eq!(unknown_intro["position"], 5);
        let r=transport(json!({"action":"target","items":[{"id":"a"},{"id":"b"}],"current":"a","direction":1,"shuffled":true})).await.unwrap();
        assert_eq!(r["id"], "b");
        assert_eq!(r["deck"]["history"], json!(["a", "b"]));
    }
    #[tokio::test]
    async fn shared_policy_and_no_ambient_authority() {
        assert_eq!(
            rank(json!({"op":"policy"})).await.unwrap(),
            json!([3000, 500])
        );
        let song = json!({"title":"晴天","artists":["周杰伦"],"durationMs":269000});
        let hit = json!({"bvid":"BV1234567890","title":"周杰伦 - 晴天","durationSeconds":269,"uploaderName":"周杰伦","playCount":80000});
        let cover = json!({"bvid":"BV0000000001","title":"周杰伦 - 晴天 (翻唱)","durationSeconds":269,"uploaderName":"其他","playCount":9000000});
        let list = rank(json!({"op":"shortlist","input":song,"items":[cover,hit]}))
            .await
            .unwrap();
        assert_eq!(list[0]["bvid"], hit["bvid"]);
        assert_eq!(list[0]["decisive"], true);
        let mut detail = hit.clone();
        detail["parts"] = json!([{"title":"晴天","page":1,"cid":101,"durationSeconds":269}]);
        let result =
            rank(json!({"op":"choose","input":song,"details":[{"detail":detail,"hit":list[0]}]}))
                .await
                .unwrap();
        assert_eq!(result["decisive"], true);
        assert_eq!(result["track"]["id"], "bilibili:BV1234567890:101");
        assert!(
            rank(json!({"op":"resolver","result":{"kind":"source","source":{"provider":"bad"}}}))
                .await
                .is_err()
        );
    }

    fn fixed_inputs() -> Vec<(&'static str, Vec<Value>)> {
        let detail = json!({
            "bvid": "BV1234567890",
            "title": "周杰伦 - 晴天",
            "uploaderName": "周杰伦",
            "uploaderId": 7,
            "aid": 123,
            "playCount": 80000,
            "coverUrl": "https://example.invalid/cover.jpg",
            "parts": [{
                "title": "晴天",
                "page": 1,
                "cid": 101,
                "durationSeconds": 269,
                "coverUrl": "https://example.invalid/part.jpg"
            }]
        });
        let entry_track = json!({
            "sourceEntryId": "r25-track",
            "title": "晴天",
            "playback": {"kind": "track", "track": "track-ref"}
        });
        let entry_video = json!({
            "sourceEntryId": "r25-video",
            "title": "晴天",
            "playback": {"kind": "source", "source": {"provider": "bilibili", "videoId": "BV1234567890"}}
        });
        let entry_resolve = json!({
            "sourceEntryId": "r25-resolve",
            "title": "晴天",
            "playback": {"kind": "resolve", "resolver": "matcher"}
        });
        let entry_match = json!({
            "sourceEntryId": "r25-search",
            "title": "晴天",
            "playback": {"kind": "match", "title": "晴天", "artists": ["周杰伦"], "durationMs": 269000}
        });
        let song = json!({"title": "晴天", "artists": ["周杰伦"], "durationMs": 269000});
        let hit = json!({
            "bvid": "BV1234567890",
            "title": "周杰伦 - 晴天",
            "durationSeconds": 269,
            "uploaderName": "周杰伦",
            "playCount": 80000,
            "decisive": true
        });
        let cover = json!({
            "bvid": "BV0000000001",
            "title": "周杰伦 - 晴天 (翻唱)",
            "durationSeconds": 269,
            "uploaderName": "其他",
            "playCount": 9000000
        });
        let resolver = json!({
            "kind": "candidates",
            "items": [{"kind": "source", "source": {"provider": "bilibili", "videoId": "BV1234567890"}}]
        });
        vec![
            ("track", vec![json!({"op": "entry", "entry": entry_track})]),
            (
                "video",
                vec![
                    json!({"op": "entry", "entry": entry_video}),
                    json!({"op": "direct", "details": [detail], "source": {"videoId": "BV1234567890"}}),
                ],
            ),
            (
                "resolve",
                vec![
                    json!({"op": "entry", "entry": entry_resolve}),
                    json!({"op": "resolver", "result": resolver}),
                    json!({"op": "direct", "details": [detail.clone()], "source": {"videoId": "BV1234567890"}}),
                ],
            ),
            (
                "search",
                vec![
                    json!({"op": "entry", "entry": entry_match}),
                    json!({"op": "keywords", "input": song}),
                    json!({"op": "shortlist", "input": song, "items": [cover, hit.clone()], "affinities": []}),
                    json!({"op": "choose", "input": song, "details": [{"detail": detail, "hit": hit}], "affinities": []}),
                ],
            ),
        ]
    }

    async fn run_worker(worker: &Worker, ops: &[Value]) -> Result<Vec<Value>, CommandError> {
        let mut outputs = Vec::with_capacity(ops.len());
        for op in ops {
            outputs.push(worker.rank(op.clone()).await?);
        }
        Ok(outputs)
    }

    async fn full_bundle_outputs(ops: &[Value]) -> Vec<Value> {
        let worker = Worker::start("legacy-test", Strategy::Full).unwrap();
        run_worker(&worker, ops).await.unwrap()
    }

    #[tokio::test]
    async fn on_demand_bundles_preserve_validation_resolution_search_and_legacy_results() {
        for (path, ops) in fixed_inputs() {
            let legacy_outputs = full_bundle_outputs(&ops).await;
            let worker = Worker::start("on-demand-test", Strategy::OnDemand).unwrap();
            let routed = run_worker(&worker, &ops).await.unwrap();
            assert_eq!(routed, legacy_outputs, "path {path} must keep results");
            if path == "track" {
                assert_eq!(routed[0]["sourceEntryId"], "r25-track");
                assert!(
                    VALIDATION_BUNDLE.len() * 4 < BUNDLE.len(),
                    "validation bundle must stay lightweight: {} vs {}",
                    VALIDATION_BUNDLE.len(),
                    BUNDLE.len()
                );
                assert!(!VALIDATION_BUNDLE.contains("opencc"));
                assert!(!VALIDATION_BUNDLE.contains("musicLexiconSeed"));
            }
        }
    }

    #[tokio::test]
    async fn on_demand_worker_reuses_full_bundle_and_recovers_after_error() {
        let inputs = fixed_inputs();
        let search_ops = &inputs[3].1;
        let track_ops = &inputs[0].1;
        let video_ops = &inputs[1].1;
        let mut sequence = Vec::new();
        sequence.extend(video_ops.iter().cloned());
        sequence.extend(search_ops.iter().cloned());
        sequence.extend(track_ops.iter().cloned());
        sequence.extend(inputs[2].1.iter().cloned());
        let expected = full_bundle_outputs(&sequence).await;
        let worker = Worker::start("on-demand-mix", Strategy::OnDemand).unwrap();
        let actual = run_worker(&worker, &sequence).await.unwrap();
        assert_eq!(
            actual, expected,
            "full bundle must serve later paths unchanged"
        );
        assert!(
            worker
                .rank(
                    json!({"op":"resolver","result":{"kind":"source","source":{"provider":"bad"}}})
                )
                .await
                .is_err()
        );
        let direct = video_ops[1].clone();
        let result = worker.rank(direct.clone()).await.unwrap();
        assert_eq!(
            vec![result],
            full_bundle_outputs(std::slice::from_ref(&direct)).await
        );
    }

    #[cfg(unix)]
    #[derive(Clone, serde::Serialize)]
    struct R25MatchSample {
        direction: String,
        iteration: usize,
        order: usize,
        arm: String,
        path: String,
        duration_ns: u64,
        ok: bool,
        error: Option<String>,
        peak_rss_bytes: u64,
    }

    #[cfg(unix)]
    fn r25_rustc_version() -> String {
        std::process::Command::new("rustc")
            .arg("--version")
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .unwrap_or_else(|| "unknown".into())
    }

    #[cfg(unix)]
    async fn r25_measure_match(
        arm: &str,
        ops: &[Value],
        expected: &[Value],
    ) -> (Result<Vec<Value>, CommandError>, u64) {
        let started = Instant::now();
        let strategy = if arm == "B" {
            Strategy::OnDemand
        } else {
            Strategy::Full
        };
        let result = match Worker::start("queue-ranking", strategy) {
            Ok(worker) => run_worker(&worker, ops).await,
            Err(error) => Err(error),
        };
        let duration_ns = started.elapsed().as_nanos().min(u64::MAX as u128) as u64;
        let checked = match result {
            Ok(outputs) if outputs == expected => Ok(outputs),
            Ok(_) => Err(invalid()),
            Err(error) => Err(error),
        };
        (checked, duration_ns)
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "R25 matching benchmark; run with --ignored --nocapture"]
    async fn r25_matching_benchmark() {
        const ROUNDS: usize = 30;
        let inputs = fixed_inputs();
        let mut expected = Vec::new();
        for (_, ops) in &inputs {
            expected.push(full_bundle_outputs(ops).await);
        }
        let mut samples = Vec::new();
        for direction in ["forward", "reverse"] {
            for iteration in 0..ROUNDS {
                for (order, arm) in if direction == "forward" {
                    ["A0", "B", "A1"].into_iter().enumerate()
                } else {
                    ["A1", "B", "A0"].into_iter().enumerate()
                } {
                    for (path_index, (path, ops)) in inputs.iter().enumerate() {
                        let (result, duration_ns) =
                            r25_measure_match(arm, ops, &expected[path_index]).await;
                        let (ok, error) = match result {
                            Ok(_) => (true, None),
                            Err(error) => (false, Some(error.code.to_owned())),
                        };
                        samples.push(R25MatchSample {
                            direction: direction.into(),
                            iteration,
                            order,
                            arm: arm.into(),
                            path: (*path).into(),
                            duration_ns,
                            ok,
                            error,
                            peak_rss_bytes:
                                crate::infrastructure::storage_governance::test_peak_rss_bytes(),
                        });
                    }
                }
            }
        }
        let mut summary = serde_json::Map::new();
        let mut failures = 0usize;
        for (path, _) in &inputs {
            let mut path_summary = serde_json::Map::new();
            for arm in ["A0", "B", "A1"] {
                let arm_samples: Vec<&R25MatchSample> = samples
                    .iter()
                    .filter(|sample| sample.arm == arm && sample.path == *path)
                    .collect();
                let mut durations: Vec<u64> = arm_samples
                    .iter()
                    .filter(|sample| sample.ok)
                    .map(|sample| sample.duration_ns)
                    .collect();
                durations.sort_unstable();
                let arm_failures = arm_samples.iter().filter(|sample| !sample.ok).count();
                failures += arm_failures;
                let percentile = |quantile: f64| -> Option<f64> {
                    if durations.is_empty() {
                        return None;
                    }
                    let index = ((durations.len() as f64 - 1.0) * quantile).round() as usize;
                    Some(durations[index] as f64 / 1_000_000.0)
                };
                path_summary.insert(
                    arm.to_owned(),
                    json!({
                        "samples": arm_samples.len(),
                        "failures": arm_failures,
                        "duration_ms": {
                            "min": durations.first().map(|value| *value as f64 / 1_000_000.0),
                            "p50": percentile(0.5),
                            "p95": percentile(0.95),
                            "max": durations.last().map(|value| *value as f64 / 1_000_000.0),
                        },
                        "peak_rss_bytes": arm_samples.iter().map(|sample| sample.peak_rss_bytes).max().unwrap_or(0),
                    }),
                );
            }
            summary.insert((*path).into(), Value::Object(path_summary));
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let environment = json!({
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
            "rustc": r25_rustc_version(),
            "iterations_per_arm_per_direction": ROUNDS,
            "directions": ["A0/B/A1", "A1/B/A0"],
            "arms": {
                "A0": "legacy full queue-ranker bundle mounted on first operation in the single shared serial worker/runtime/context",
                "B": "production on-demand strategy in the single shared serial worker/runtime/context: mounts lightweight validation, track or full scoring globals lazily and reuses them; full ranker serves all later operations",
                "A1": "legacy full queue-ranker bundle mounted on first operation in the single shared serial worker/runtime/context (same baseline as A0, interleaved after B)",
            },
            "bundle_bytes": {
                "legacy_full": BUNDLE.len(),
                "validation": VALIDATION_BUNDLE.len(),
                "track": TRACK_BUNDLE.len(),
            },
            "process_peak_rss_bytes": crate::infrastructure::storage_governance::test_peak_rss_bytes(),
            "note": "Measures the production single-worker on-demand strategy against the legacy full-bundle baseline with fresh cold workers per sample and fixed inputs for track, explicit video, resolve and search paths; every sample output is compared with the full-bundle reference, including identical search results. Real network, full queue_resolution IPC and desktop UI are not executed.",
        });
        let report = json!({
            "benchmark": "r25-matching-on-demand",
            "generated_at_unix": now,
            "environment": environment,
            "summary": &summary,
            "samples": &samples,
        });
        let output_dir = std::env::var_os("BILIMUSIC_R25_BENCH_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("bilimusic-r25-bench"));
        std::fs::create_dir_all(&output_dir).unwrap();
        std::fs::write(
            output_dir.join("R25-match-bench.json"),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
        let mut csv = String::from(
            "direction,iteration,order,arm,path,duration_ns,ok,error,peak_rss_bytes\n",
        );
        for sample in &samples {
            csv.push_str(&format!(
                "{},{},{},{},{},{},{},{},{}\n",
                sample.direction,
                sample.iteration,
                sample.order,
                sample.arm,
                sample.path,
                sample.duration_ns,
                sample.ok,
                sample.error.as_deref().unwrap_or(""),
                sample.peak_rss_bytes
            ));
        }
        std::fs::write(output_dir.join("R25-match-bench.csv"), csv).unwrap();
        println!("R25 matching benchmark output: {}", output_dir.display());
        println!("{}", serde_json::to_string_pretty(&summary).unwrap());
        assert_eq!(failures, 0, "R25 matching benchmark recorded failures");
    }
}
