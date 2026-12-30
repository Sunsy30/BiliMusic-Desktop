use super::{record_timeline, timeline_code, timeline_outcome};
use crate::infrastructure::diagnostics::{Area, Diagnostics, Input, Outcome, Step};
use crate::infrastructure::operation_timeline::TimelineRecord;
use crate::plugin_runtime::{PluginFailure, error_codes};
use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const FAULT_WINDOW: Duration = Duration::from_secs(5 * 60);
const FAULT_LIMIT: usize = 3;
const SAMPLE_WINDOW: Duration = Duration::from_secs(60);
const SAMPLES_PER_STAGE: u8 = 2;
const SAMPLES_PER_WINDOW: u16 = 128;

#[derive(Clone, Copy)]
pub(super) enum StopReason {
    Disabled,
    Updated,
    Revoked,
    CatalogUnavailable,
    PermissionChanged,
    AccountChanged,
    SafeMode,
    Idle,
    Shutdown,
}

impl StopReason {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Updated => "updated",
            Self::Revoked => "revoked",
            Self::CatalogUnavailable => "catalogUnavailable",
            Self::PermissionChanged => "permissionChanged",
            Self::AccountChanged => "accountChanged",
            Self::SafeMode => "safeMode",
            Self::Idle => "idle",
            Self::Shutdown => "shutdown",
        }
    }
}

#[derive(Default)]
pub(super) struct Faults(HashMap<(String, String), VecDeque<Instant>>);

impl Faults {
    fn prune(&mut self, now: Instant) {
        self.0.retain(|_, faults| {
            faults.retain(|fault| now.saturating_duration_since(*fault) < FAULT_WINDOW);
            !faults.is_empty()
        });
    }

    pub(super) fn record(&mut self, id: &str, digest: &str, now: Instant) {
        self.prune(now);
        let faults = self.0.entry((id.into(), digest.into())).or_default();
        if faults.len() == FAULT_LIMIT {
            faults.pop_front();
        }
        faults.push_back(now);
    }

    pub(super) fn cooling_down(&mut self, id: &str, digest: &str, now: Instant) -> bool {
        self.prune(now);
        self.0
            .get(&(id.into(), digest.into()))
            .is_some_and(|faults| faults.len() == FAULT_LIMIT)
    }

    pub(super) fn retry(&mut self, id: &str, digest: &str) {
        self.0.remove(&(id.into(), digest.into()));
    }
}

pub(super) struct DiagnosticSamples {
    since: Instant,
    total: [u16; 2],
    by_plugin: HashMap<(String, Step, Option<String>), u8>,
}

impl Default for DiagnosticSamples {
    fn default() -> Self {
        Self {
            since: Instant::now(),
            total: [0; 2],
            by_plugin: HashMap::new(),
        }
    }
}

impl DiagnosticSamples {
    pub(super) fn allow(
        &mut self,
        plugin: &str,
        step: Step,
        failure: Option<String>,
        now: Instant,
    ) -> bool {
        if now.saturating_duration_since(self.since) >= SAMPLE_WINDOW {
            self.since = now;
            self.total = [0; 2];
            self.by_plugin.clear();
        }
        let total = &mut self.total[usize::from(failure.is_some())];
        if *total == SAMPLES_PER_WINDOW {
            return false;
        }
        let count = self
            .by_plugin
            .entry((plugin.into(), step, failure))
            .or_default();
        if *count == SAMPLES_PER_STAGE {
            return false;
        }
        *count += 1;
        *total += 1;
        true
    }
}

fn timeline_event(step: Step) -> (&'static str, &'static str) {
    match step {
        Step::PluginActivate => ("activate", "plugin"),
        Step::PluginQueue => ("queue", "queue"),
        Step::PluginExecute => ("execute", "plugin"),
        Step::PluginCapability => ("capability", "plugin"),
        Step::PluginRender => ("page-render", "page"),
        Step::PluginPackageCheck => ("package-check", "plugin"),
        Step::PluginPageSkeleton => ("skeleton", "page"),
        Step::PluginPageCreated => ("page-created", "page"),
        Step::PluginPageLoaded => ("page-loaded", "page"),
        Step::PluginPagePainted => ("page-painted", "page"),
        Step::PluginPageVisible => ("page-visible", "page"),
        Step::PluginPagePresented => ("page-presented", "page"),
        Step::PluginPageReopened => ("page-reopened", "page"),
        Step::PluginPageRestored => ("page-restored", "page"),
        Step::PluginDeactivate => ("deactivate", "plugin"),
        Step::PluginExit => ("exit", "plugin"),
        _ => ("state", "plugin"),
    }
}

fn record_plugin_timeline(
    app: &AppHandle,
    operation: &str,
    id: &str,
    step: Step,
    elapsed: Duration,
    failure: Option<&PluginFailure>,
) {
    let (event, subject) = timeline_event(step);
    record_timeline(
        app,
        TimelineRecord {
            key: operation,
            event,
            subject,
            outcome: timeline_outcome(failure),
            code: failure.map(timeline_code),
            duration: Some(elapsed),
            plugin_id: Some(id),
            ..Default::default()
        },
    );
}

pub(super) fn diagnostic_event(
    app: &AppHandle,
    operation: &str,
    id: &str,
    version: &str,
    step: Step,
    elapsed: Duration,
    failure: Option<&PluginFailure>,
) {
    let outcome = match failure.map(|error| error.code.as_str()) {
        None => Outcome::Succeeded,
        Some("cancelled" | "user_cancelled" | "stale_context") => Outcome::Cancelled,
        Some(_) => Outcome::Failed,
    };
    if let Some(sink) = crate::interface::plugin_device::capture(app, id) {
        sink(
            serde_json::json!({"kind":"runtime","operation":operation,"stage":timeline_event(step).0,"version":version,"durationMs":elapsed.as_millis(),"error":failure}),
        );
    }
    record_plugin_timeline(app, operation, id, step, elapsed, failure);
    let code = failure.map(|error| error_codes::diagnostic(&error.code));
    let cause = failure
        .and_then(|error| error.diagnostic_cause.as_deref())
        .filter(|cause| error_codes::safe_cause(cause));
    // Distinguish two upstream failures (e.g. DNS and HTTP 503) without
    // indexing user-controlled strings or increasing the global budget.
    let sample = code.filter(|_| outcome == Outcome::Failed).map(|code| {
        if let Some(cause) = cause {
            format!("{code}/{cause}")
        } else {
            code.to_owned()
        }
    });
    let host = app.state::<super::PluginHost>();
    if !host
        .samples
        .lock()
        .is_ok_and(|mut samples| samples.allow(id, step, sample, Instant::now()))
    {
        return;
    }
    let mut event = Input::new(operation, Area::Plugin, step, outcome);
    event.plugin_id = Some(id.into());
    event.plugin_version = Some(version.into());
    event.elapsed_ms = Some(elapsed.as_millis() as u64);
    event.code = code.map(str::to_owned);
    event.initial_code = cause.map(str::to_owned);
    app.state::<Diagnostics>().record(None, event);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooldown_is_per_digest_and_expires_or_retries_independently() {
        let mut faults = Faults::default();
        let time = Instant::now();
        for _ in 0..FAULT_LIMIT {
            faults.record("author.tool", "digest1", time);
        }
        faults.record("author.tool", "digest2", time);
        assert!(faults.cooling_down("author.tool", "digest1", time));
        assert!(!faults.cooling_down("author.tool", "digest2", time));
        faults.retry("author.tool", "digest2");
        assert!(faults.cooling_down("author.tool", "digest1", time));
        assert!(!faults.cooling_down("author.tool", "digest1", time + FAULT_WINDOW));
    }

    #[test]
    fn repeated_failures_do_not_hide_a_different_error_or_bypass_the_window_cap() {
        let mut samples = DiagnosticSamples::default();
        let now = samples.since;
        for _ in 0..SAMPLES_PER_STAGE {
            assert!(samples.allow(
                "author.tool",
                Step::PluginExecute,
                Some("auth_required".into()),
                now
            ));
        }
        assert!(!samples.allow(
            "author.tool",
            Step::PluginExecute,
            Some("auth_required".into()),
            now
        ));
        assert!(samples.allow(
            "author.tool",
            Step::PluginExecute,
            Some("rate_limited".into()),
            now
        ));
        samples.total[1] = SAMPLES_PER_WINDOW;
        assert!(!samples.allow(
            "author.tool",
            Step::PluginExecute,
            Some("offline".into()),
            now
        ));
    }

    #[test]
    fn routine_traffic_does_not_spend_failure_samples() {
        let mut samples = DiagnosticSamples::default();
        let time = samples.since;
        for _ in 0..SAMPLES_PER_STAGE {
            assert!(samples.allow("author.tool", Step::PluginExecute, None, time));
        }
        assert!(!samples.allow("author.tool", Step::PluginExecute, None, time));
        assert!(samples.allow(
            "author.tool",
            Step::PluginExecute,
            Some("auth_required".into()),
            time
        ));
        assert!(samples.allow(
            "author.tool",
            Step::PluginExecute,
            None,
            time + SAMPLE_WINDOW
        ));
    }
}
