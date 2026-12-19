use crate::infrastructure::plugins::valid_plugin_id;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const MAX_EVENTS: usize = 2048;
const MAX_EVENTS_PER_TIMELINE: usize = 256;
const MAX_PENDING_KEYS: usize = 128;
const MAX_PENDING_PER_KEY: usize = 64;
const MAX_PENDING_EVENTS: usize = 512;
const MAX_LINKS: usize = 128;
const MAX_AGE: Duration = Duration::from_secs(5 * 60);
const MAX_TIME_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
const MAX_METRIC: f64 = 1_000_000_000_000.0;

const EVENTS: &[&str] = &[
    "click",
    "dispatch",
    "queue",
    "activate",
    "execute",
    "capability",
    "host-call",
    "reply",
    "content",
    "interactive",
    "progress",
    "playback-progress",
    "skeleton",
    "callback",
    "page-created",
    "page-loaded",
    "page-painted",
    "page-visible",
    "page-presented",
    "page-reopened",
    "page-restored",
    "page-render",
    "page-destroy",
    "package-check",
    "cancel",
    "timeout",
    "deactivate",
    "exit",
    "cleanup",
    "bind",
    "state",
    "late",
    "storage",
];
const SUBJECTS: &[&str] = &["plugin", "page", "queue", "storage", "player", "content"];
const OUTCOMES: &[&str] = &[
    "started",
    "succeeded",
    "failed",
    "cancelled",
    "timeout",
    "unknown",
];
const HITS: &[&str] = &[
    "cache", "memory", "network", "shared", "local", "miss", "unknown",
];
const UNITS: &[&str] = &["ms", "bytes", "count", "items", "requests", "round-trips"];
const CODES: &[&str] = &[
    "cancelled",
    "timeout",
    "stale_context",
    "permission_denied",
    "limit_exceeded",
    "busy",
    "worker_exit",
    "invalid_argument",
    "failed",
    "unknown",
];

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Clock {
    Web,
    Native,
}

impl Clock {
    fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Native => "native",
        }
    }
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineEvent {
    pub timeline: String,
    pub id: String,
    pub event: String,
    pub clock: Clock,
    pub at_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_trips: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

impl TimelineEvent {
    pub fn native(
        timeline: String,
        id: String,
        event: &str,
        at_ms: f64,
        duration: Option<Duration>,
    ) -> Self {
        Self {
            timeline,
            id,
            event: event.into(),
            clock: Clock::Native,
            at_ms,
            duration_ms: duration.map(|value| value.as_secs_f64() * 1000.0),
            parent: None,
            edge: None,
            missing: None,
            subject: None,
            outcome: None,
            code: None,
            depth: None,
            peak: None,
            round_trips: None,
            bytes: None,
            hit: None,
            unit: None,
            value: None,
            cancelled: None,
            plugin_id: None,
        }
    }

    fn sanitize_fields(&mut self) -> bool {
        if !token(&self.id, 64)
            || !EVENTS.contains(&self.event.as_str())
            || !finite_range(self.at_ms, MAX_TIME_MS)
        {
            return false;
        }
        self.duration_ms = self
            .duration_ms
            .filter(|value| finite_range(*value, MAX_TIME_MS));
        self.parent = self.parent.take().filter(|value| token(value, 64));
        self.edge = self.edge.take().filter(|value| token(value, 48));
        self.missing = self.missing.take().filter(|value| token(value, 48));
        self.subject = self
            .subject
            .take()
            .filter(|value| SUBJECTS.contains(&value.as_str()));
        self.outcome = self
            .outcome
            .take()
            .filter(|value| OUTCOMES.contains(&value.as_str()));
        self.code = self
            .code
            .take()
            .filter(|value| CODES.contains(&value.as_str()));
        self.hit = self
            .hit
            .take()
            .filter(|value| HITS.contains(&value.as_str()));
        self.unit = self
            .unit
            .take()
            .filter(|value| UNITS.contains(&value.as_str()));
        self.value = self.value.filter(|value| finite_range(*value, MAX_METRIC));
        self.depth = self.depth.filter(|value| *value <= 10_000);
        self.peak = self.peak.filter(|value| *value <= 10_000);
        self.round_trips = self.round_trips.filter(|value| *value <= 10_000);
        self.bytes = self.bytes.filter(|value| *value <= 1_000_000_000_000);
        self.plugin_id = self.plugin_id.take().filter(|value| valid_plugin_id(value));
        true
    }

    fn sanitized(mut self) -> Option<Self> {
        if !uuid_v4(&self.timeline) || !self.sanitize_fields() {
            return None;
        }
        Some(self)
    }
}

/// Compact native observation; optional fields stay empty unless measured.
#[derive(Default)]
pub struct TimelineRecord<'a> {
    pub key: &'a str,
    pub event: &'a str,
    pub subject: &'a str,
    pub outcome: &'a str,
    pub code: Option<&'a str>,
    pub duration: Option<Duration>,
    pub bytes: Option<u64>,
    pub round_trips: Option<u32>,
    pub hit: Option<&'a str>,
    pub depth: Option<u32>,
    pub plugin_id: Option<&'a str>,
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineInput {
    pub timeline: String,
    pub id: String,
    pub event: String,
    pub at_ms: f64,
    #[serde(default)]
    pub duration_ms: Option<f64>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub edge: Option<String>,
    #[serde(default)]
    pub missing: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub depth: Option<u32>,
    #[serde(default)]
    pub peak: Option<u32>,
    #[serde(default)]
    pub round_trips: Option<u32>,
    #[serde(default)]
    pub bytes: Option<u64>,
    #[serde(default)]
    pub hit: Option<String>,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub value: Option<f64>,
    #[serde(default)]
    pub cancelled: Option<bool>,
    #[serde(default)]
    pub plugin_id: Option<String>,
    /// Existing local request/page identifier mapped to this temporary timeline.
    #[serde(default)]
    pub link: Option<String>,
}

impl TimelineInput {
    fn into_event(self) -> Option<(TimelineEvent, Option<String>)> {
        let link = self.link.filter(|value| uuid_v4(value));
        let event = TimelineEvent {
            timeline: self.timeline,
            id: self.id,
            event: self.event,
            clock: Clock::Web,
            at_ms: self.at_ms,
            duration_ms: self.duration_ms,
            parent: self.parent,
            edge: self.edge,
            missing: self.missing,
            subject: self.subject,
            outcome: self.outcome,
            code: self.code,
            depth: self.depth,
            peak: self.peak,
            round_trips: self.round_trips,
            bytes: self.bytes,
            hit: self.hit,
            unit: self.unit,
            value: self.value,
            cancelled: self.cancelled,
            plugin_id: self.plugin_id,
        }
        .sanitized()?;
        Some((event, link))
    }
}

#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineView {
    pub timeline: String,
    pub events: Vec<TimelineEvent>,
    pub summary: serde_json::Value,
    pub missing_edges: Vec<String>,
}

struct StoredEvent {
    recorded_at: Instant,
    timeline: String,
    event: TimelineEvent,
}

struct Link {
    timeline: String,
    at: Instant,
}

#[derive(Default)]
struct State {
    events: VecDeque<StoredEvent>,
    pending: HashMap<String, VecDeque<(Instant, TimelineEvent)>>,
    links: HashMap<String, Link>,
    finished: HashMap<String, Instant>,
    peaks: HashMap<String, u32>,
}

impl State {
    fn oldest_pending_key(&self) -> Option<String> {
        self.pending
            .iter()
            .filter_map(|(key, events)| events.front().map(|(at, _)| (*at, key.clone())))
            .min_by_key(|(at, _)| *at)
            .map(|(_, key)| key)
    }

    fn prune(&mut self, now: Instant) {
        self.events
            .retain(|stored| now.saturating_duration_since(stored.recorded_at) < MAX_AGE);
        while self.events.len() > MAX_EVENTS {
            self.events.pop_front();
        }
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for stored in &self.events {
            *counts.entry(stored.timeline.as_str()).or_default() += 1;
        }
        if counts
            .values()
            .any(|count| *count > MAX_EVENTS_PER_TIMELINE)
        {
            let mut excess: HashMap<String, usize> = counts
                .into_iter()
                .map(|(key, count)| {
                    (
                        key.to_owned(),
                        count.saturating_sub(MAX_EVENTS_PER_TIMELINE),
                    )
                })
                .collect();
            let mut kept = VecDeque::with_capacity(self.events.len());
            while let Some(stored) = self.events.pop_front() {
                let drop = excess.get_mut(&stored.timeline).is_some_and(|remaining| {
                    if *remaining > 0 {
                        *remaining -= 1;
                        true
                    } else {
                        false
                    }
                });
                if !drop {
                    kept.push_back(stored);
                }
            }
            self.events = kept;
        }
        self.pending.retain(|_, events| {
            events.retain(|(at, _)| now.saturating_duration_since(*at) < MAX_AGE);
            if events.len() > MAX_PENDING_PER_KEY {
                events.drain(..events.len() - MAX_PENDING_PER_KEY);
            }
            !events.is_empty()
        });
        while self.pending.len() > MAX_PENDING_KEYS {
            let Some(key) = self.oldest_pending_key() else {
                break;
            };
            self.pending.remove(&key);
        }
        let mut pending_total: usize = self.pending.values().map(VecDeque::len).sum();
        while pending_total > MAX_PENDING_EVENTS {
            let Some(key) = self.oldest_pending_key() else {
                break;
            };
            if let Some(events) = self.pending.remove(&key) {
                pending_total -= events.len();
            }
        }
        self.links
            .retain(|_, link| now.saturating_duration_since(link.at) < MAX_AGE);
        while self.links.len() > MAX_LINKS {
            let oldest = self
                .links
                .iter()
                .min_by_key(|(_, link)| link.at)
                .map(|(key, _)| key.clone());
            let Some(key) = oldest else {
                break;
            };
            self.links.remove(&key);
        }
        self.finished
            .retain(|_, at| now.saturating_duration_since(*at) < MAX_AGE);
        while self.finished.len() > MAX_EVENTS {
            let oldest = self
                .finished
                .iter()
                .min_by_key(|(_, at)| **at)
                .map(|(key, _)| key.clone());
            let Some(key) = oldest else {
                break;
            };
            self.finished.remove(&key);
        }
        let live: HashSet<&str> = self
            .events
            .iter()
            .map(|stored| stored.timeline.as_str())
            .collect();
        self.peaks.retain(|key, _| live.contains(key.as_str()));
    }

    fn push(&mut self, mut event: TimelineEvent, now: Instant) {
        let timeline = event.timeline.clone();
        if self.finished.contains_key(&timeline) {
            return;
        }
        if event.event == "queue"
            && let Some(depth) = event.depth
        {
            let peak = self.peaks.entry(timeline.clone()).or_insert(0);
            *peak = (*peak).max(depth);
            if event.peak.is_none() {
                event.peak = Some(*peak);
            }
        }
        self.events.push_back(StoredEvent {
            recorded_at: now,
            timeline,
            event,
        });
    }

    fn bind(&mut self, timeline: &str, key: &str, now: Instant) {
        match self.links.get_mut(key) {
            Some(link) => {
                link.timeline = timeline.to_owned();
                link.at = now;
            }
            None => {
                self.links.insert(
                    key.to_owned(),
                    Link {
                        timeline: timeline.to_owned(),
                        at: now,
                    },
                );
            }
        }
        if let Some(events) = self.pending.remove(key) {
            for (at, mut event) in events {
                event.timeline = timeline.to_owned();
                self.push(event, at);
            }
        }
    }
}

pub struct OperationTimeline {
    origin: Instant,
    enabled: AtomicBool,
    state: Mutex<State>,
}

impl Default for OperationTimeline {
    fn default() -> Self {
        Self {
            origin: Instant::now(),
            enabled: AtomicBool::new(false),
            state: Mutex::new(State::default()),
        }
    }
}

impl OperationTimeline {
    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// Development-only explicit opt-in. Release builds stay at zero sampling.
    pub fn set_enabled(&self, enabled: bool) -> bool {
        if enabled && !cfg!(debug_assertions) {
            self.enabled.store(false, Ordering::Release);
            self.clear();
            return false;
        }
        let previous = self.enabled.swap(enabled, Ordering::AcqRel);
        if !enabled && previous {
            self.clear();
        }
        enabled
    }

    pub fn clear(&self) {
        if let Ok(mut state) = self.state.lock() {
            *state = State::default();
        }
    }

    pub fn now_ms(&self) -> f64 {
        self.origin.elapsed().as_secs_f64() * 1000.0
    }

    pub fn record_web(&self, input: TimelineInput) -> Result<bool, &'static str> {
        if !self.enabled() {
            return Ok(false);
        }
        let (event, link) = input.into_event().ok_or("诊断事件无效")?;
        let now = Instant::now();
        let Ok(mut state) = self.state.lock() else {
            return Ok(false);
        };
        if let Some(key) = link {
            state.bind(&event.timeline, &key, now);
        }
        state.push(event, now);
        state.prune(now);
        Ok(true)
    }

    pub fn link(&self, timeline: &str, key: &str) {
        if !self.enabled() || !uuid_v4(timeline) || !uuid_v4(key) {
            return;
        }
        let now = Instant::now();
        if let Ok(mut state) = self.state.lock() {
            state.bind(timeline, key, now);
            state.prune(now);
        }
    }

    pub fn record_native(&self, key: &str, mut event: TimelineEvent) {
        if !self.enabled() || !uuid_v4(key) || !event.sanitize_fields() {
            return;
        }
        let now = Instant::now();
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        let timeline = state.links.get(key).map(|link| link.timeline.clone());
        if let Some(timeline) = timeline {
            event.timeline = timeline;
            state.push(event, now);
        } else {
            let pending = state.pending.entry(key.to_owned()).or_default();
            pending.push_back((now, event));
        }
        state.prune(now);
    }

    pub fn finish(&self, timeline: &str) {
        if !self.enabled() || !uuid_v4(timeline) {
            return;
        }
        let now = Instant::now();
        if let Ok(mut state) = self.state.lock() {
            state.finished.insert(timeline.to_owned(), now);
            state.prune(now);
        }
    }

    pub fn snapshot(&self, timeline: Option<&str>) -> Vec<TimelineView> {
        if !self.enabled() {
            return Vec::new();
        }
        let now = Instant::now();
        let Ok(mut state) = self.state.lock() else {
            return Vec::new();
        };
        state.prune(now);
        let mut timelines: Vec<String> = match timeline {
            Some(id) if uuid_v4(id) => vec![id.to_owned()],
            Some(_) => return Vec::new(),
            None => {
                let mut seen = HashSet::new();
                let mut result = Vec::new();
                for stored in state.events.iter().rev() {
                    if seen.insert(stored.timeline.clone()) {
                        result.push(stored.timeline.clone());
                        if result.len() >= 16 {
                            break;
                        }
                    }
                }
                result
            }
        };
        timelines.retain(|id| state.events.iter().any(|item| &item.timeline == id));
        timelines
            .into_iter()
            .map(|id| {
                let events: Vec<TimelineEvent> = state
                    .events
                    .iter()
                    .filter(|item| item.timeline == id)
                    .map(|item| item.event.clone())
                    .collect();
                let summary = summarize(&events, state.peaks.get(&id).copied());
                let mut missing_edges: Vec<String> = events
                    .iter()
                    .filter_map(|event| event.missing.clone())
                    .collect::<HashSet<_>>()
                    .into_iter()
                    .collect();
                missing_edges.sort();
                TimelineView {
                    timeline: id,
                    events,
                    summary,
                    missing_edges,
                }
            })
            .collect()
    }
}

fn uuid_v4(value: &str) -> bool {
    value.len() == 36
        && uuid::Uuid::parse_str(value)
            .ok()
            .is_some_and(|parsed| parsed.get_version_num() == 4)
}

fn token(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_' | b'.')
        })
}

fn finite_range(value: f64, max: f64) -> bool {
    value.is_finite() && (0.0..=max).contains(&value)
}

fn unknown() -> serde_json::Value {
    serde_json::json!({"unknown": true})
}

fn known(value: serde_json::Value, unit: Option<&str>) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert("value".into(), value);
    if let Some(unit) = unit {
        object.insert("unit".into(), serde_json::Value::String(unit.into()));
    }
    serde_json::Value::Object(object)
}

fn union_duration(
    events: &[TimelineEvent],
    clock: Clock,
    predicate: impl Fn(&TimelineEvent) -> bool,
) -> Option<f64> {
    let mut intervals: Vec<(f64, f64)> = events
        .iter()
        .filter(|event| event.clock == clock && predicate(event))
        .filter_map(|event| {
            let duration = event.duration_ms?;
            if duration <= 0.0 {
                return None;
            }
            Some(((event.at_ms - duration).max(0.0), event.at_ms))
        })
        .collect();
    if intervals.is_empty() {
        return None;
    }
    intervals.sort_by(|left, right| left.0.total_cmp(&right.0));
    let mut total = 0.0;
    let mut start = intervals[0].0;
    let mut end = intervals[0].1;
    for (next_start, next_end) in intervals.into_iter().skip(1) {
        if next_start <= end {
            end = end.max(next_end);
        } else {
            total += end - start;
            start = next_start;
            end = next_end;
        }
    }
    total += end - start;
    Some(total)
}

fn summarize(events: &[TimelineEvent], stored_peak: Option<u32>) -> serde_json::Value {
    let first = |name: &str| events.iter().find(|event| event.event == name);
    let latest = |name: &str| events.iter().rev().find(|event| event.event == name);
    let click = first("click");
    let interactive = first("interactive");
    let interactive_duration = click.zip(interactive).and_then(|(click, interactive)| {
        (click.clock == interactive.clock && interactive.at_ms >= click.at_ms)
            .then_some(interactive.at_ms - click.at_ms)
    });
    let queue = latest("queue");
    let depth = queue
        .and_then(|event| event.depth)
        .or_else(|| events.iter().filter_map(|event| event.depth).max());
    let peak = stored_peak
        .into_iter()
        .chain(events.iter().filter_map(|event| event.peak))
        .max();
    let round_trips: u32 = events
        .iter()
        .filter_map(|event| event.round_trips)
        .fold(0u32, |total, value| total.saturating_add(value));
    let bytes: u64 = events
        .iter()
        .filter_map(|event| event.bytes)
        .fold(0u64, |total, value| total.saturating_add(value));
    let hits: Vec<String> = events
        .iter()
        .filter_map(|event| event.hit.clone())
        .filter(|hit| hit != "unknown")
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let hit = match hits.as_slice() {
        [] => None,
        [only] => Some(only.clone()),
        _ => Some("mixed".into()),
    };
    let progress = latest("playback-progress").and_then(|event| {
        event
            .value
            .map(|value| known(serde_json::json!(value), event.unit.as_deref()))
    });
    let wait_union: serde_json::Map<String, serde_json::Value> = [Clock::Web, Clock::Native]
        .into_iter()
        .filter_map(|clock| {
            union_duration(events, clock, |event| event.event == "queue").map(|value| {
                (
                    clock.as_str().into(),
                    serde_json::json!({"value": value, "unit": "ms"}),
                )
            })
        })
        .collect();
    let total_union: serde_json::Map<String, serde_json::Value> = [Clock::Web, Clock::Native]
        .into_iter()
        .filter_map(|clock| {
            union_duration(events, clock, |event| event.duration_ms.is_some()).map(|value| {
                (
                    clock.as_str().into(),
                    serde_json::json!({"value": value, "unit": "ms"}),
                )
            })
        })
        .collect();
    let parent = events
        .iter()
        .find(|event| event.event == "dispatch" && event.duration_ms.is_some())
        .or_else(|| events.iter().find(|event| event.duration_ms.is_some()));
    let cancelled = events.iter().any(|event| {
        event.cancelled == Some(true) || event.outcome.as_deref() == Some("cancelled")
    });
    let host_calls = events
        .iter()
        .filter(|event| event.event == "host-call")
        .count();
    let replies = events.iter().filter(|event| event.event == "reply").count();
    let mut domains: Vec<&str> = events
        .iter()
        .map(|event| event.clock.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    domains.sort();
    serde_json::json!({
        "click": click.map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "atMs": event.at_ms}), None)).unwrap_or_else(unknown),
        "queue": depth.map(|value| known(serde_json::json!(value), Some("requests"))).unwrap_or_else(unknown),
        "peak": peak.map(|value| known(serde_json::json!(value), Some("requests"))).unwrap_or_else(unknown),
        "activate": first("activate").map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "atMs": event.at_ms}), None)).unwrap_or_else(unknown),
        "hostCalls": if host_calls == 0 { unknown() } else { known(serde_json::json!(host_calls), Some("count")) },
        "replies": if replies == 0 { unknown() } else { known(serde_json::json!(replies), Some("count")) },
        "content": latest("content").filter(|event| event.outcome.as_deref() == Some("succeeded") || event.outcome.is_none()).map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "atMs": event.at_ms}), None)).unwrap_or_else(unknown),
        "skeleton": first("skeleton").map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "atMs": event.at_ms}), None)).unwrap_or_else(unknown),
        "callback": first("callback").map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "atMs": event.at_ms}), None)).unwrap_or_else(unknown),
        "storage": latest("storage").map(|event| known(serde_json::json!({"outcome": event.outcome, "bytes": event.bytes, "hit": event.hit}), None)).unwrap_or_else(unknown),
        "interactive": interactive_duration.map(|value| known(serde_json::json!(value), Some("ms"))).unwrap_or_else(unknown),
        "progress": progress.unwrap_or_else(unknown),
        "roundTrips": if round_trips > 0 { known(serde_json::json!(round_trips), Some("round-trips")) } else { unknown() },
        "bytes": if bytes > 0 { known(serde_json::json!(bytes), Some("bytes")) } else { unknown() },
        "hit": hit.map(|value| known(serde_json::json!(value), None)).unwrap_or_else(unknown),
        "cancelled": known(serde_json::json!(cancelled), None),
        "waitUnion": if wait_union.is_empty() { unknown() } else { serde_json::Value::Object(wait_union) },
        "durationUnion": if total_union.is_empty() { unknown() } else { serde_json::Value::Object(total_union) },
        "parentRoundTrip": parent.map(|event| known(serde_json::json!({"clock": event.clock.as_str(), "durationMs": event.duration_ms, "includesChild": true}), Some("ms"))).unwrap_or_else(unknown),
        "clockDomains": domains
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uuid() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn input(timeline: &str, id: &str, event: &str, at: f64) -> TimelineInput {
        TimelineInput {
            timeline: timeline.into(),
            id: id.into(),
            event: event.into(),
            at_ms: at,
            duration_ms: None,
            parent: None,
            edge: None,
            missing: None,
            subject: None,
            outcome: None,
            code: None,
            depth: None,
            peak: None,
            round_trips: None,
            bytes: None,
            hit: None,
            unit: None,
            value: None,
            cancelled: None,
            plugin_id: None,
            link: None,
        }
    }

    #[test]
    fn disabled_timeline_samples_nothing() {
        let timeline = OperationTimeline::default();
        let id = uuid();
        assert!(!timeline.record_web(input(&id, "w1", "click", 1.0)).unwrap());
        assert!(timeline.snapshot(None).is_empty());
    }

    #[test]
    fn concurrent_waits_use_interval_union_and_parent_does_not_double_count() {
        let timeline = OperationTimeline::default();
        assert!(timeline.set_enabled(true));
        let id = uuid();
        let mut first = input(&id, "w1", "queue", 30.0);
        first.duration_ms = Some(20.0);
        timeline.record_web(first).unwrap();
        let mut second = input(&id, "w2", "queue", 40.0);
        second.duration_ms = Some(20.0);
        timeline.record_web(second).unwrap();
        let mut dispatch = input(&id, "w3", "dispatch", 50.0);
        dispatch.duration_ms = Some(45.0);
        timeline.record_web(dispatch).unwrap();
        let view = timeline.snapshot(Some(&id)).remove(0);
        assert_eq!(view.summary["waitUnion"]["web"]["value"], 30.0);
        assert_eq!(view.summary["durationUnion"]["web"]["value"], 45.0);
        assert_eq!(
            view.summary["parentRoundTrip"]["value"]["includesChild"],
            true
        );
    }

    #[test]
    fn local_events_merge_when_linked_and_late_events_after_finish_are_dropped() {
        let timeline = OperationTimeline::default();
        assert!(timeline.set_enabled(true));
        let id = uuid();
        let key = uuid();
        timeline.record_native(
            &key,
            TimelineEvent::native(String::new(), "n1".into(), "page-created", 10.0, None),
        );
        let mut link = input(&id, "w1", "bind", 1.0);
        link.link = Some(key.clone());
        timeline.record_web(link).unwrap();
        timeline.finish(&id);
        timeline.record_web(input(&id, "w2", "late", 2.0)).unwrap();
        let view = timeline.snapshot(Some(&id)).remove(0);
        assert!(
            view.events
                .iter()
                .any(|event| event.id == "n1" && event.timeline == id)
        );
        assert!(!view.events.iter().any(|event| event.id == "w2"));
    }

    #[test]
    fn clocks_are_not_mixed_and_clear_removes_all_events() {
        let timeline = OperationTimeline::default();
        assert!(timeline.set_enabled(true));
        let id = uuid();
        let mut web = input(&id, "w1", "queue", 30.0);
        web.duration_ms = Some(20.0);
        timeline.record_web(web).unwrap();
        let mut native = TimelineEvent::native(
            String::new(),
            "n1".into(),
            "queue",
            30.0,
            Some(Duration::from_millis(20)),
        );
        native.subject = Some("queue".into());
        timeline.link(&id, &id);
        timeline.record_native(&id, native);
        let view = timeline.snapshot(Some(&id)).remove(0);
        assert_eq!(view.summary["waitUnion"]["web"]["value"], 20.0);
        assert_eq!(view.summary["waitUnion"]["native"]["value"], 20.0);
        assert_eq!(
            view.summary["clockDomains"],
            serde_json::json!(["native", "web"])
        );
        timeline.clear();
        assert!(timeline.snapshot(None).is_empty());
        assert!(!timeline.set_enabled(false));
    }

    #[test]
    fn store_is_bounded_and_privacy_fields_are_rejected() {
        let timeline = OperationTimeline::default();
        assert!(timeline.set_enabled(true));
        let id = uuid();
        for index in 0..400 {
            timeline
                .record_web(input(&id, &format!("w{index}"), "state", index as f64))
                .unwrap();
        }
        let view = timeline.snapshot(Some(&id)).remove(0);
        assert!(view.events.len() <= MAX_EVENTS_PER_TIMELINE);
        let mut leaked = input(&id, "leak", "state", 1.0);
        leaked.code = Some("https://secret.example/account".into());
        timeline.record_web(leaked).unwrap();
        let mut unknown_field = serde_json::to_value(input(&id, "raw", "state", 1.0)).unwrap();
        unknown_field["message"] = serde_json::json!("secret body");
        assert!(serde_json::from_value::<TimelineInput>(unknown_field).is_err());
    }
}
