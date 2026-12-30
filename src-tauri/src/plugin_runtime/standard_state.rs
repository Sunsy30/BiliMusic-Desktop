//! Host authority for standard page lifecycles, quotas and frame scheduling.
//!
//! One table belongs to each owner worker instance. Generations are monotonic
//! per `(view, page)` until the instance stops; quotas use a single monotonic
//! clock (injectable in tests) and atomic reservations as described by the
//! standard UI async-state contract.

use super::PluginFailure;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::Notify;

pub(crate) const DIRTY_EVENT: &str = "bilimusic-standard-page-dirty";
const PAGE_CAPACITY: i64 = 60_000;
const PLUGIN_CAPACITY: i64 = 120_000;
/// Fixed-point milli-tokens refilled per elapsed millisecond.
const PAGE_RATE: i64 = 60;
const PLUGIN_RATE: i64 = 120;
const ONE_TOKEN: i64 = 1_000;
const MAX_FRAME_PAGES: usize = 64;
/// An emitted dirty event normally leads to an acknowledged `render` control
/// that consumes the reservation. If the event was lost (for example before
/// the frontend listener was ready), re-arm it after this bounded interval.
const RENDER_RESERVATION_TIMEOUT_MS: u64 = 5_000;

#[derive(Clone)]
pub(crate) enum StandardClock {
    Real(Instant),
    #[cfg(test)]
    Manual(Arc<AtomicU64>),
}

impl StandardClock {
    fn now_ms(&self) -> u64 {
        match self {
            Self::Real(origin) => origin.elapsed().as_millis() as u64,
            #[cfg(test)]
            Self::Manual(now) => now.load(Ordering::SeqCst),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PageStatus {
    Active,
    Suspended,
}

#[derive(Clone, Debug)]
struct PageRecord {
    view: String,
    page: String,
    generation: u64,
    status: PageStatus,
    tokens: i64,
    last_ms: u64,
    dirty_pending: bool,
    render_reserved: bool,
    render_reserved_at_ms: Option<u64>,
}

#[derive(Debug)]
struct PluginLedger {
    tokens: i64,
    last_ms: u64,
    frame_reserved: bool,
    frame_pending: bool,
    frame_in_flight: bool,
}

#[derive(Debug)]
struct Inner {
    pages: HashMap<(String, String), PageRecord>,
    by_page: HashMap<String, (String, String)>,
    last_generation: HashMap<(String, String), u64>,
    plugin: PluginLedger,
    closed: bool,
    invalid_events: u64,
    forged_touched: u64,
    rejected_render: u64,
}

#[derive(Default)]
struct Identity {
    plugin: String,
    instance: String,
}

pub(crate) type DirtySink = Arc<dyn Fn(Value) + Send + Sync>;

pub(crate) struct StandardState {
    inner: Mutex<Inner>,
    clock: StandardClock,
    notify: Notify,
    identity: Mutex<Identity>,
    sink: Mutex<Option<DirtySink>>,
}

fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "标准页面已失效")
}

fn protocol(message: &str) -> PluginFailure {
    PluginFailure::new("invalid_argument", message)
}

impl StandardState {
    pub(crate) fn new() -> Self {
        Self::with_clock(StandardClock::Real(Instant::now()))
    }

    pub(crate) fn with_clock(clock: StandardClock) -> Self {
        let now = clock.now_ms();
        Self {
            inner: Mutex::new(Inner {
                pages: HashMap::new(),
                by_page: HashMap::new(),
                last_generation: HashMap::new(),
                plugin: PluginLedger {
                    tokens: PLUGIN_CAPACITY,
                    last_ms: now,
                    frame_reserved: false,
                    frame_pending: false,
                    frame_in_flight: false,
                },
                closed: false,
                invalid_events: 0,
                forged_touched: 0,
                rejected_render: 0,
            }),
            clock,
            notify: Notify::new(),
            identity: Mutex::new(Identity::default()),
            sink: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn manual(now_ms: u64) -> (Self, Arc<AtomicU64>) {
        let clock = Arc::new(AtomicU64::new(now_ms));
        (
            Self::with_clock(StandardClock::Manual(clock.clone())),
            clock,
        )
    }

    #[cfg(test)]
    pub(crate) fn advance_clock(clock: &AtomicU64, delta_ms: u64) {
        clock.fetch_add(delta_ms, Ordering::SeqCst);
    }

    pub(crate) fn active_page_count(&self) -> usize {
        self.lock().pages.len()
    }

    pub(crate) fn set_identity(&self, plugin: &str, instance: &str) {
        if let Ok(mut identity) = self.identity.lock() {
            identity.plugin = plugin.to_owned();
            identity.instance = instance.to_owned();
        }
    }

    pub(crate) fn set_sink(&self, sink: DirtySink) {
        if let Ok(mut slot) = self.sink.lock() {
            *slot = Some(sink);
        }
    }

    pub(crate) fn notify_wake(&self) {
        self.notify.notify_one();
    }

    pub(crate) async fn notified(&self) {
        self.notify.notified().await;
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn now(&self) -> u64 {
        self.clock.now_ms()
    }

    fn record_invalid(inner: &mut Inner) {
        inner.invalid_events = inner.invalid_events.saturating_add(1);
    }

    fn refill_page(record: &mut PageRecord, now: u64) {
        if now > record.last_ms {
            let elapsed = now
                .saturating_sub(record.last_ms)
                .min(i64::MAX as u64 / PAGE_RATE as u64) as i64;
            record.tokens = record
                .tokens
                .saturating_add(elapsed.saturating_mul(PAGE_RATE))
                .min(PAGE_CAPACITY);
            record.last_ms = now;
        }
    }

    fn refill_plugin(plugin: &mut PluginLedger, now: u64) {
        if now > plugin.last_ms {
            let elapsed = now
                .saturating_sub(plugin.last_ms)
                .min(i64::MAX as u64 / PLUGIN_RATE as u64) as i64;
            let reserved = if plugin.frame_reserved { ONE_TOKEN } else { 0 };
            let cap = PLUGIN_CAPACITY - reserved;
            plugin.tokens = plugin
                .tokens
                .saturating_add(elapsed.saturating_mul(PLUGIN_RATE))
                .min(cap);
            plugin.last_ms = now;
        }
    }

    fn clear_page_quota(record: &mut PageRecord, now: u64) {
        record.tokens = PAGE_CAPACITY;
        record.last_ms = now;
        record.dirty_pending = false;
        record.render_reserved = false;
        record.render_reserved_at_ms = None;
    }

    fn reset_plugin(inner: &mut Inner, now: u64) {
        inner.plugin = PluginLedger {
            tokens: PLUGIN_CAPACITY,
            last_ms: now,
            frame_reserved: false,
            frame_pending: false,
            frame_in_flight: false,
        };
    }

    fn emit_payload(&self, payload: Value) {
        let sink = self.sink.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if let Some(sink) = sink {
            sink(payload);
        }
    }

    fn payload_for(&self, view: &str, page: &str, generation: u64) -> Value {
        let identity = self.identity.lock().unwrap_or_else(|p| p.into_inner());
        json!({
            "instance": identity.instance,
            "plugin": identity.plugin,
            "viewId": view,
            "page": page,
            "generation": generation,
        })
    }

    fn emit_dirty(&self, dirty: Vec<(String, String, u64)>) {
        for (view, page, generation) in dirty {
            self.emit_payload(self.payload_for(&view, &page, generation));
        }
    }

    fn find_key(inner: &Inner, page: &str) -> Option<(String, String)> {
        inner.by_page.get(page).cloned()
    }

    fn resolve_key(inner: &Inner, view: Option<&str>, page: &str) -> Option<(String, String)> {
        match view {
            Some(view) => Some((view.to_owned(), page.to_owned())),
            None => Self::find_key(inner, page),
        }
    }

    pub(crate) fn open(&self, view: &str, page: &str) -> Result<u64, PluginFailure> {
        if view.is_empty() || page.is_empty() {
            return Err(stale());
        }
        let now = self.now();
        let mut inner = self.lock();
        if inner.closed {
            return Err(stale());
        }
        if let Some((existing_view, _)) = inner.by_page.get(page)
            && existing_view != view
        {
            return Err(stale());
        }
        let key = (view.to_owned(), page.to_owned());
        let next = inner
            .last_generation
            .get(&key)
            .copied()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(stale)?;
        inner.last_generation.insert(key.clone(), next);
        inner.pages.insert(
            key.clone(),
            PageRecord {
                view: view.to_owned(),
                page: page.to_owned(),
                generation: next,
                status: PageStatus::Active,
                tokens: PAGE_CAPACITY,
                last_ms: now,
                dirty_pending: false,
                render_reserved: false,
                render_reserved_at_ms: None,
            },
        );
        inner.by_page.insert(page.to_owned(), key);
        drop(inner);
        self.notify_wake();
        Ok(next)
    }

    pub(crate) fn current_generation(&self, view: &str, page: &str) -> Option<u64> {
        let inner = self.lock();
        let key = (view.to_owned(), page.to_owned());
        inner
            .pages
            .get(&key)
            .map(|record| record.generation)
            .or_else(|| inner.last_generation.get(&key).copied())
    }

    pub(crate) fn suspend(&self, view: Option<&str>, page: &str) -> Result<u64, PluginFailure> {
        let now = self.now();
        let mut inner = self.lock();
        let Some(key) = Self::resolve_key(&inner, view, page) else {
            return Err(stale());
        };
        let Some(record) = inner.pages.get_mut(&key) else {
            return Err(stale());
        };
        record.status = PageStatus::Suspended;
        Self::clear_page_quota(record, now);
        Ok(record.generation)
    }

    /// Activates a suspended page for the first state after suspension (or the
    /// legacy resume control) and allocates a fresh generation.
    pub(crate) fn resume(&self, view: Option<&str>, page: &str) -> Result<u64, PluginFailure> {
        let now = self.now();
        let mut inner = self.lock();
        if inner.closed {
            return Err(stale());
        }
        let Some(key) = Self::resolve_key(&inner, view, page) else {
            return Err(stale());
        };
        let Some(record) = inner.pages.get(&key) else {
            return Err(stale());
        };
        if record.status == PageStatus::Active {
            return Ok(record.generation);
        }
        let next = inner
            .last_generation
            .get(&key)
            .copied()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(stale)?;
        inner.last_generation.insert(key.clone(), next);
        if let Some(record) = inner.pages.get_mut(&key) {
            record.generation = next;
            record.status = PageStatus::Active;
            Self::clear_page_quota(record, now);
        }
        drop(inner);
        self.notify_wake();
        Ok(next)
    }

    pub(crate) fn close(&self, view: Option<&str>, page: &str) -> Result<u64, PluginFailure> {
        let mut inner = self.lock();
        let Some(key) = Self::resolve_key(&inner, view, page) else {
            return Err(stale());
        };
        let Some(record) = inner.pages.remove(&key) else {
            return Err(stale());
        };
        inner.by_page.remove(page);
        let generation = record.generation;
        inner.last_generation.insert(key, generation);
        drop(inner);
        self.notify_wake();
        Ok(generation)
    }

    pub(crate) fn close_by_page(&self, page: &str) {
        let mut inner = self.lock();
        if let Some(key) = Self::find_key(&inner, page)
            && let Some(record) = inner.pages.remove(&key)
        {
            inner.last_generation.insert(key, record.generation);
        }
        inner.by_page.remove(page);
    }

    pub(crate) fn close_all(&self) {
        let now = self.now();
        let mut inner = self.lock();
        inner.closed = true;
        inner.pages.clear();
        inner.by_page.clear();
        inner.last_generation.clear();
        Self::reset_plugin(&mut inner, now);
    }

    #[cfg(test)]
    pub(crate) fn is_active(&self, page: &str, generation: u64) -> bool {
        let inner = self.lock();
        let Some(key) = Self::find_key(&inner, page) else {
            return false;
        };
        inner
            .pages
            .get(&key)
            .is_some_and(|r| r.status == PageStatus::Active && r.generation == generation)
    }

    pub(crate) fn active_generation(&self, view: &str, page: &str) -> Option<u64> {
        let inner = self.lock();
        inner
            .pages
            .get(&(view.to_owned(), page.to_owned()))
            .filter(|record| record.status == PageStatus::Active)
            .map(|record| record.generation)
    }

    #[cfg(test)]
    pub(crate) fn status_page(&self, view: &str, page: &str) -> Option<PageStatus> {
        let inner = self.lock();
        inner
            .pages
            .get(&(view.to_owned(), page.to_owned()))
            .map(|record| record.status)
    }

    /// Host-injected job preparation. Explicit `generation` values come from
    /// `extension_standard_view` after a lifecycle transition; absent values
    /// are prepared here for internal timer jobs and test helpers.
    pub(crate) fn prepare_job(
        &self,
        args: &mut Value,
        page: &str,
        view: Option<&str>,
    ) -> Result<u64, PluginFailure> {
        let now = self.now();
        let generation = {
            let mut inner = self.lock();
            if inner.closed {
                return Err(stale());
            }
            let args_page = args.get("page").and_then(Value::as_str);
            if args_page != Some(page) {
                return Err(stale());
            }
            let kind = args
                .get("message")
                .and_then(|m| m.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let explicit = args.get("generation").and_then(Value::as_u64);
            let view_hint = view;
            let generation;
            if let Some(given) = explicit {
                let key = Self::resolve_key(&inner, view_hint, page);
                match kind {
                    "close" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        if inner.last_generation.get(&key).copied() != Some(given) {
                            return Err(stale());
                        }
                        generation = given;
                    }
                    "suspend" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get_mut(&key) else {
                            return Err(stale());
                        };
                        if record.generation != given {
                            return Err(stale());
                        }
                        record.status = PageStatus::Suspended;
                        Self::clear_page_quota(record, now);
                        generation = given;
                    }
                    "render" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get_mut(&key) else {
                            return Err(stale());
                        };
                        if record.status != PageStatus::Active || record.generation != given {
                            return Err(stale());
                        }
                        if !record.render_reserved {
                            inner.rejected_render = inner.rejected_render.saturating_add(1);
                            return Err(protocol("标准页面 render 缺少宿主预约"));
                        }
                        record.render_reserved = false;
                        record.render_reserved_at_ms = None;
                        generation = given;
                    }
                    _ => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get(&key) else {
                            return Err(stale());
                        };
                        if record.status != PageStatus::Active || record.generation != given {
                            return Err(stale());
                        }
                        generation = given;
                    }
                }
            } else {
                // Internal transitions (timer jobs and direct runtime helpers).
                let key = Self::resolve_key(&inner, view_hint, page);
                match kind {
                    "open" => {
                        let view_name = view_hint.unwrap_or("default");
                        // Re-enter open allocation below without double-locking.
                        if inner.closed {
                            return Err(stale());
                        }
                        if let Some((existing_view, _)) = inner.by_page.get(page)
                            && existing_view != view_name
                        {
                            return Err(stale());
                        }
                        let key = (view_name.to_owned(), page.to_owned());
                        let next = inner
                            .last_generation
                            .get(&key)
                            .copied()
                            .unwrap_or(0)
                            .checked_add(1)
                            .ok_or_else(stale)?;
                        inner.last_generation.insert(key.clone(), next);
                        inner.pages.insert(
                            key.clone(),
                            PageRecord {
                                view: view_name.to_owned(),
                                page: page.to_owned(),
                                generation: next,
                                status: PageStatus::Active,
                                tokens: PAGE_CAPACITY,
                                last_ms: now,
                                dirty_pending: false,
                                render_reserved: false,
                                render_reserved_at_ms: None,
                            },
                        );
                        inner.by_page.insert(page.to_owned(), key);
                        generation = next;
                    }
                    "state" | "resume" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get(&key) else {
                            return Err(stale());
                        };
                        if record.status == PageStatus::Suspended {
                            let next = inner
                                .last_generation
                                .get(&key)
                                .copied()
                                .unwrap_or(0)
                                .checked_add(1)
                                .ok_or_else(stale)?;
                            inner.last_generation.insert(key.clone(), next);
                            if let Some(record) = inner.pages.get_mut(&key) {
                                record.generation = next;
                                record.status = PageStatus::Active;
                                Self::clear_page_quota(record, now);
                            }
                            generation = next;
                        } else {
                            generation = record.generation;
                        }
                    }
                    "suspend" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get_mut(&key) else {
                            return Err(stale());
                        };
                        record.status = PageStatus::Suspended;
                        Self::clear_page_quota(record, now);
                        generation = record.generation;
                    }
                    "close" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.remove(&key) else {
                            return Err(stale());
                        };
                        inner.by_page.remove(page);
                        generation = record.generation;
                        inner.last_generation.insert(key, generation);
                    }
                    "render" => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get_mut(&key) else {
                            return Err(stale());
                        };
                        if record.status != PageStatus::Active {
                            return Err(stale());
                        }
                        if !record.render_reserved {
                            inner.rejected_render = inner.rejected_render.saturating_add(1);
                            return Err(protocol("标准页面 render 缺少宿主预约"));
                        }
                        record.render_reserved = false;
                        record.render_reserved_at_ms = None;
                        generation = record.generation;
                    }
                    _ => {
                        let Some(key) = key else {
                            return Err(stale());
                        };
                        let Some(record) = inner.pages.get(&key) else {
                            return Err(stale());
                        };
                        if record.status != PageStatus::Active {
                            return Err(stale());
                        }
                        generation = record.generation;
                    }
                }
                if let Some(object) = args.as_object_mut() {
                    object.insert("generation".into(), json!(generation));
                }
            }
            generation
        };
        self.retry_dispatch();
        Ok(generation)
    }

    /// Re-check a prepared job right before it is spawned (PageQueue or timer).
    pub(crate) fn validate_prepared(
        &self,
        args: &Value,
        page: &str,
        view: Option<&str>,
    ) -> Result<u64, PluginFailure> {
        let inner = self.lock();
        if inner.closed || args.get("page").and_then(Value::as_str) != Some(page) {
            return Err(stale());
        }
        let Some(generated) = args.get("generation").and_then(Value::as_u64) else {
            return Err(stale());
        };
        let kind = args
            .get("message")
            .and_then(|m| m.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let key = Self::resolve_key(&inner, view, page);
        match kind {
            "close" => {
                let matched = key
                    .as_ref()
                    .and_then(|key| inner.last_generation.get(key))
                    .copied()
                    .map(|value| value == generated)
                    .unwrap_or_else(|| {
                        view.is_none()
                            && inner.last_generation.iter().any(|((_, key_page), value)| {
                                key_page == page && *value == generated
                            })
                    });
                if !matched {
                    return Err(stale());
                }
            }
            "suspend" => {
                let Some(key) = key else {
                    return Err(stale());
                };
                let Some(record) = inner.pages.get(&key) else {
                    return Err(stale());
                };
                if record.generation != generated {
                    return Err(stale());
                }
            }
            _ => {
                let Some(key) = key else {
                    return Err(stale());
                };
                let Some(record) = inner.pages.get(&key) else {
                    return Err(stale());
                };
                if record.status != PageStatus::Active || record.generation != generated {
                    return Err(stale());
                }
            }
        }
        Ok(generated)
    }

    /// Mark a dirty report accepted. Returns true when the report is valid.
    pub(crate) fn report_dirty(&self, page: &str, generation: u64) -> bool {
        let valid = {
            let mut inner = self.lock();
            let Some(key) = Self::find_key(&inner, page) else {
                Self::record_invalid(&mut inner);
                return false;
            };
            let Some(record) = inner.pages.get(&key) else {
                Self::record_invalid(&mut inner);
                return false;
            };
            if record.status != PageStatus::Active || record.generation != generation {
                Self::record_invalid(&mut inner);
                return false;
            }
            let Some(record) = inner.pages.get_mut(&key) else {
                return false;
            };
            if !record.dirty_pending && !record.render_reserved {
                record.dirty_pending = true;
            }
            true
        };
        if valid {
            self.retry_dispatch();
            self.notify_wake();
        }
        valid
    }

    fn expire_render_reservations_locked(inner: &mut Inner, now: u64) {
        for record in inner.pages.values_mut() {
            if record.status != PageStatus::Active || !record.render_reserved {
                continue;
            }
            let Some(reserved_at) = record.render_reserved_at_ms else {
                record.render_reserved_at_ms = Some(now);
                continue;
            };
            if now.saturating_sub(reserved_at) < RENDER_RESERVATION_TIMEOUT_MS {
                continue;
            }
            record.render_reserved = false;
            record.render_reserved_at_ms = None;
            // The previous notification was never consumed by a render.
            // Release the reservation and re-arm the dirty report so a later
            // worker report or wake tick can deliver the refresh again.
            record.dirty_pending = true;
        }
    }

    fn dispatch_dirty_locked(inner: &mut Inner, now: u64) -> Vec<(String, String, u64)> {
        Self::expire_render_reservations_locked(inner, now);
        Self::refill_plugin(&mut inner.plugin, now);
        let mut keys: Vec<(String, String)> = inner
            .pages
            .iter()
            .filter(|(_, record)| {
                record.status == PageStatus::Active
                    && record.dirty_pending
                    && !record.render_reserved
            })
            .map(|(key, _)| key.clone())
            .collect();
        keys.sort();
        let mut out = Vec::new();
        for key in keys {
            if inner.plugin.tokens < ONE_TOKEN {
                break;
            }
            let Some(record) = inner.pages.get_mut(&key) else {
                continue;
            };
            Self::refill_page(record, now);
            if record.tokens < ONE_TOKEN {
                continue;
            }
            record.tokens -= ONE_TOKEN;
            record.render_reserved = true;
            record.render_reserved_at_ms = Some(now);
            record.dirty_pending = false;
            inner.plugin.tokens -= ONE_TOKEN;
            out.push((record.view.clone(), record.page.clone(), record.generation));
        }
        out
    }

    pub(crate) fn retry_dispatch(&self) {
        let now = self.now();
        let events = {
            let mut inner = self.lock();
            Self::refill_plugin(&mut inner.plugin, now);
            Self::dispatch_dirty_locked(&mut inner, now)
        };
        self.emit_dirty(events);
    }

    /// Validate a worker capability Call carrying page/pageGeneration.
    pub(crate) fn validate_call(&self, page: &str, generation: Option<u64>) -> bool {
        let inner = self.lock();
        let Some(generation) = generation else {
            return false;
        };
        let Some(key) = Self::find_key(&inner, page) else {
            return false;
        };
        inner
            .pages
            .get(&key)
            .is_some_and(|r| r.status == PageStatus::Active && r.generation == generation)
    }

    pub(crate) fn report_frame_pending(&self, pages: &[(&str, u64)]) -> Result<(), PluginFailure> {
        let mut inner = self.lock();
        if pages.len() > MAX_FRAME_PAGES {
            Self::record_invalid(&mut inner);
            return Err(protocol("标准页面 framePending 列表过大"));
        }
        let mut seen = HashSet::new();
        for &(page, generation) in pages {
            if !seen.insert((page, generation)) {
                continue;
            }
            let Some(key) = Self::find_key(&inner, page) else {
                Self::record_invalid(&mut inner);
                return Err(stale());
            };
            let valid = inner.pages.get(&key).is_some_and(|record| {
                record.status == PageStatus::Active && record.generation == generation
            });
            if !valid {
                Self::record_invalid(&mut inner);
                return Err(stale());
            }
        }
        if inner.closed {
            return Err(stale());
        }
        inner.plugin.frame_pending = true;
        drop(inner);
        self.notify_wake();
        Ok(())
    }

    /// Atomically reserve the plugin frame token and compute blocked pages.
    pub(crate) fn try_start_frame(&self) -> Option<Value> {
        let now = self.now();
        let mut inner = self.lock();
        if inner.closed {
            return None;
        }
        Self::refill_plugin(&mut inner.plugin, now);
        if !inner.plugin.frame_pending
            || inner.plugin.frame_in_flight
            || inner.plugin.tokens < ONE_TOKEN
        {
            return None;
        }
        inner.plugin.tokens -= ONE_TOKEN;
        inner.plugin.frame_reserved = true;
        inner.plugin.frame_in_flight = true;
        inner.plugin.frame_pending = false;
        let mut blocked: Vec<(String, u64)> = Vec::new();
        for record in inner.pages.values_mut() {
            if record.status != PageStatus::Active {
                continue;
            }
            Self::refill_page(record, now);
            if record.tokens < ONE_TOKEN {
                blocked.push((record.page.clone(), record.generation));
            }
        }
        blocked.sort();
        let payload: Vec<Value> = blocked
            .into_iter()
            .map(|(page, generation)| json!({"page": page, "generation": generation}))
            .collect();
        Some(json!({"blockedPages": payload}))
    }

    /// Settle an in-flight frame tick. Returns true when any touched page was
    /// ignored as forged.
    pub(crate) fn finish_frame(
        &self,
        worked: bool,
        touched: &[(String, u64)],
        pending: bool,
    ) -> Result<(), PluginFailure> {
        let now = self.now();
        let mut inner = self.lock();
        if !inner.plugin.frame_in_flight || !inner.plugin.frame_reserved {
            Self::record_invalid(&mut inner);
            return Err(protocol("标准页面 frame 结算缺少预约"));
        }
        Self::refill_plugin(&mut inner.plugin, now);
        let mut keys: Vec<(String, String)> = Vec::new();
        let mut seen = HashSet::new();
        for (page, generation) in touched {
            if !seen.insert((page.clone(), *generation)) {
                // Duplicate entries are harmless and counted once.
                continue;
            }
            let Some(key) = Self::find_key(&inner, page) else {
                inner.forged_touched = inner.forged_touched.saturating_add(1);
                continue;
            };
            let valid = inner.pages.get(&key).is_some_and(|record| {
                record.status == PageStatus::Active && record.generation == *generation
            });
            if valid {
                keys.push(key);
            } else {
                inner.forged_touched = inner.forged_touched.saturating_add(1);
            }
        }
        for key in &keys {
            if let Some(record) = inner.pages.get_mut(key) {
                Self::refill_page(record, now);
                record.tokens = record.tokens.saturating_sub(ONE_TOKEN);
            }
        }
        let consumed = worked || !keys.is_empty();
        inner.plugin.frame_reserved = false;
        inner.plugin.frame_in_flight = false;
        if !consumed {
            inner.plugin.tokens = inner
                .plugin
                .tokens
                .saturating_add(ONE_TOKEN)
                .min(PLUGIN_CAPACITY);
        }
        if pending {
            inner.plugin.frame_pending = true;
        }
        let events = Self::dispatch_dirty_locked(&mut inner, now);
        drop(inner);
        self.emit_dirty(events);
        self.notify_wake();
        Ok(())
    }

    pub(crate) fn fail_frame(&self) {
        let mut inner = self.lock();
        inner.plugin.frame_reserved = false;
        inner.plugin.frame_in_flight = false;
        drop(inner);
        self.notify_wake();
    }

    #[cfg(test)]
    pub(crate) fn frame_in_flight(&self) -> bool {
        self.lock().plugin.frame_in_flight
    }

    #[cfg(test)]
    pub(crate) fn frame_reserved(&self) -> bool {
        self.lock().plugin.frame_reserved
    }

    #[cfg(test)]
    pub(crate) fn plugin_available(&self) -> i64 {
        let now = self.now();
        let mut inner = self.lock();
        Self::refill_plugin(&mut inner.plugin, now);
        inner.plugin.tokens.div_euclid(ONE_TOKEN)
    }

    #[cfg(test)]
    pub(crate) fn page_available(&self, view: &str, page: &str) -> Option<i64> {
        let now = self.now();
        let mut inner = self.lock();
        let record = inner.pages.get_mut(&(view.to_owned(), page.to_owned()))?;
        Self::refill_page(record, now);
        Some(record.tokens.div_euclid(ONE_TOKEN))
    }

    #[cfg(test)]
    pub(crate) fn page_tokens_fixed(&self, view: &str, page: &str) -> Option<i64> {
        let now = self.now();
        let mut inner = self.lock();
        let record = inner.pages.get_mut(&(view.to_owned(), page.to_owned()))?;
        Self::refill_page(record, now);
        Some(record.tokens)
    }

    #[cfg(test)]
    pub(crate) fn dirty_pending(&self, view: &str, page: &str) -> bool {
        let inner = self.lock();
        inner
            .pages
            .get(&(view.to_owned(), page.to_owned()))
            .is_some_and(|record| record.dirty_pending)
    }

    #[cfg(test)]
    pub(crate) fn render_reserved(&self, view: &str, page: &str) -> bool {
        let inner = self.lock();
        inner
            .pages
            .get(&(view.to_owned(), page.to_owned()))
            .is_some_and(|record| record.render_reserved)
    }

    #[cfg(test)]
    pub(crate) fn invalid_events(&self) -> u64 {
        self.lock().invalid_events
    }

    #[cfg(test)]
    pub(crate) fn forged_touched(&self) -> u64 {
        self.lock().forged_touched
    }

    #[cfg(test)]
    pub(crate) fn rejected_render(&self) -> u64 {
        self.lock().rejected_render
    }

    /// Milliseconds until a deferred quota reservation may become available.
    pub(crate) fn next_wake_ms(&self) -> Option<u64> {
        let now = self.now();
        let inner = self.lock();
        if inner.closed {
            return None;
        }
        let plugin = &inner.plugin;
        let plugin_def = if plugin.tokens < ONE_TOKEN {
            ((ONE_TOKEN - plugin.tokens + PLUGIN_RATE - 1) / PLUGIN_RATE) as u64
        } else {
            0
        };
        let mut waits = Vec::new();
        if plugin.frame_pending && !plugin.frame_in_flight && !plugin.frame_reserved {
            waits.push(plugin_def);
        }
        for record in inner.pages.values() {
            if record.status != PageStatus::Active {
                continue;
            }
            if record.render_reserved {
                let reserved_at = record.render_reserved_at_ms.unwrap_or(now);
                let elapsed = now.saturating_sub(reserved_at);
                waits.push(RENDER_RESERVATION_TIMEOUT_MS.saturating_sub(elapsed));
                continue;
            }
            if !record.dirty_pending {
                continue;
            }
            let elapsed = now
                .saturating_sub(record.last_ms)
                .min(i64::MAX as u64 / PAGE_RATE as u64) as i64;
            let current = record
                .tokens
                .saturating_add(elapsed.saturating_mul(PAGE_RATE))
                .min(PAGE_CAPACITY);
            let page_def = if current < ONE_TOKEN {
                ((ONE_TOKEN - current + PAGE_RATE - 1) / PAGE_RATE) as u64
            } else {
                0
            };
            let need = plugin_def.max(page_def);
            if plugin.tokens >= ONE_TOKEN && current >= ONE_TOKEN {
                // Runnable now; wake immediately to retry dispatch.
                return Some(0);
            }
            waits.push(need);
        }
        if inner.plugin.frame_pending
            && !inner.plugin.frame_in_flight
            && !inner.plugin.frame_reserved
            && plugin.tokens >= ONE_TOKEN
        {
            return Some(0);
        }
        waits.into_iter().min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    fn dirty_sink(state: &StandardState) -> Arc<StdMutex<Vec<Value>>> {
        let events = Arc::new(StdMutex::new(Vec::new()));
        let sink_events = events.clone();
        state.set_sink(Arc::new(move |payload| {
            sink_events.lock().unwrap().push(payload);
        }));
        events
    }

    fn render(state: &StandardState, view: &str, page: &str) -> u64 {
        let generation = state
            .active_generation(view, page)
            .expect("active page generation");
        assert!(state.report_dirty(page, generation));
        let mut args = json!({
            "page": page,
            "generation": generation,
            "message": {"kind": "render"},
        });
        let prepared = state
            .prepare_job(&mut args, page, Some(view))
            .expect("render prepared");
        assert_eq!(prepared, generation);
        generation
    }

    #[test]
    fn generations_are_monotonic_across_close_reopen_and_resume_only_for_suspended_pages() {
        let (state, _clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let first = state.open("view", "page").unwrap();
        assert_eq!(first, 1);
        state.suspend(Some("view"), "page").unwrap();
        assert_eq!(
            state.status_page("view", "page"),
            Some(PageStatus::Suspended)
        );
        let mut args = json!({"page": "page", "message": {"kind": "suspend"}});
        state.prepare_job(&mut args, "page", Some("view")).unwrap();
        assert_eq!(
            state.status_page("view", "page"),
            Some(PageStatus::Suspended)
        );
        let resumed = state.resume(Some("view"), "page").unwrap();
        assert_eq!(resumed, 2);
        let mut active = json!({"page": "page", "message": {"kind": "state", "value": 1}});
        state
            .prepare_job(&mut active, "page", Some("view"))
            .unwrap();
        assert_eq!(active["generation"], json!(2));
        assert_eq!(state.resume(Some("view"), "page").unwrap(), 2);
        state.close(Some("view"), "page").unwrap();
        let reopened = state.open("view", "page").unwrap();
        assert_eq!(reopened, 3);
        assert_eq!(state.active_generation("view", "page"), Some(3));
        assert_eq!(state.current_generation("view", "page"), Some(3));
        assert!(!state.is_active("page", 2));
        assert!(state.is_active("page", 3));
    }

    #[test]
    fn dirty_dispatch_respects_page_and_plugin_quota_and_resumes_after_clock() {
        let (state, clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let events = dirty_sink(&state);
        state.open("view", "a").unwrap();
        for _ in 0..60 {
            render(&state, "view", "a");
        }
        assert_eq!(state.page_available("view", "a"), Some(0));
        events.lock().unwrap().clear();
        assert!(state.report_dirty("a", 1));
        assert!(events.lock().unwrap().is_empty());
        assert!(state.dirty_pending("view", "a"));
        state.retry_dispatch();
        assert!(events.lock().unwrap().is_empty());
        assert!(state.dirty_pending("view", "a"));
        StandardState::advance_clock(&clock, 16);
        state.retry_dispatch();
        assert!(events.lock().unwrap().is_empty());
        StandardState::advance_clock(&clock, 1);
        state.retry_dispatch();
        assert_eq!(events.lock().unwrap().len(), 1);
        assert_eq!(events.lock().unwrap()[0]["generation"], json!(1));
        assert!(state.render_reserved("view", "a"));
        assert!(!state.dirty_pending("view", "a"));
        let mut duplicate = json!({"page": "a", "generation": 1, "message": {"kind": "render"}});
        state
            .prepare_job(&mut duplicate, "a", Some("view"))
            .unwrap();
        let mut forged = json!({"page": "a", "generation": 1, "message": {"kind": "render"}});
        assert!(state.prepare_job(&mut forged, "a", Some("view")).is_err());
        assert_eq!(state.rejected_render(), 1);
    }

    #[test]
    fn lost_dirty_notification_recovers_after_bounded_reservation_timeout() {
        let (state, clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let events = dirty_sink(&state);
        state.open("view", "a").unwrap();
        assert!(state.report_dirty("a", 1));
        assert_eq!(events.lock().unwrap().len(), 1);
        assert!(state.render_reserved("view", "a"));
        assert_eq!(state.next_wake_ms(), Some(RENDER_RESERVATION_TIMEOUT_MS));

        // Simulate the first notification being lost before a receiver attaches.
        events.lock().unwrap().clear();
        StandardState::advance_clock(&clock, RENDER_RESERVATION_TIMEOUT_MS - 1);
        assert_eq!(state.next_wake_ms(), Some(1));
        state.retry_dispatch();
        assert!(events.lock().unwrap().is_empty());
        assert!(state.render_reserved("view", "a"));

        StandardState::advance_clock(&clock, 1);
        assert_eq!(state.next_wake_ms(), Some(0));
        state.retry_dispatch();
        {
            let received = events.lock().unwrap();
            assert_eq!(received.len(), 1);
            assert_eq!(received[0]["page"], json!("a"));
            assert_eq!(received[0]["generation"], json!(1));
        }
        assert!(state.render_reserved("view", "a"));
        assert_eq!(state.next_wake_ms(), Some(RENDER_RESERVATION_TIMEOUT_MS));

        // A later worker report re-arms and delivers after the timer has expired.
        events.lock().unwrap().clear();
        StandardState::advance_clock(&clock, RENDER_RESERVATION_TIMEOUT_MS);
        assert!(state.report_dirty("a", 1));
        {
            let received = events.lock().unwrap();
            assert_eq!(received.len(), 1);
            assert_eq!(received[0]["generation"], json!(1));
        }
        assert!(state.render_reserved("view", "a"));
        let mut args = json!({
            "page": "a",
            "generation": 1,
            "message": {"kind": "render"},
        });
        state
            .prepare_job(&mut args, "a", Some("view"))
            .expect("render prepared");
        assert!(!state.render_reserved("view", "a"));
    }

    #[test]
    fn stale_generation_dirty_notification_cannot_refresh_resumed_page() {
        let (state, clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let events = dirty_sink(&state);
        state.open("view", "a").unwrap();
        assert!(state.report_dirty("a", 1));
        assert_eq!(events.lock().unwrap().len(), 1);
        assert!(state.render_reserved("view", "a"));
        state.suspend(Some("view"), "a").unwrap();
        assert!(!state.render_reserved("view", "a"));
        assert_eq!(state.resume(Some("view"), "a").unwrap(), 2);
        events.lock().unwrap().clear();

        // A late notification for the suspended generation is rejected.
        assert!(!state.report_dirty("a", 1));
        assert!(events.lock().unwrap().is_empty());
        assert!(!state.render_reserved("view", "a"));
        StandardState::advance_clock(&clock, RENDER_RESERVATION_TIMEOUT_MS);
        state.retry_dispatch();
        assert!(events.lock().unwrap().is_empty());
        assert!(!state.render_reserved("view", "a"));

        // The resumed generation can still request and receive a refresh.
        assert!(state.report_dirty("a", 2));
        {
            let received = events.lock().unwrap();
            assert_eq!(received.len(), 1);
            assert_eq!(received[0]["generation"], json!(2));
            assert_eq!(received[0]["page"], json!("a"));
        }
        assert!(state.render_reserved("view", "a"));
    }

    #[test]
    fn frame_reservation_is_atomic_and_empty_ticks_refund_while_touched_debt_blocks() {
        let (state, clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let _events = dirty_sink(&state);
        state.open("view", "a").unwrap();
        for _ in 0..60 {
            render(&state, "view", "a");
        }
        assert_eq!(state.page_available("view", "a"), Some(0));
        let plugin_before = state.plugin_available();
        state.report_frame_pending(&[]).unwrap();
        let tick = state.try_start_frame().expect("frame reserved");
        assert_eq!(
            tick["blockedPages"],
            json!([{"page": "a", "generation": 1}])
        );
        assert!(state.frame_in_flight());
        assert_eq!(state.plugin_available(), plugin_before - 1);
        // Empty tick refunds the reservation.
        state.finish_frame(false, &[], false).unwrap();
        assert_eq!(state.plugin_available(), plugin_before);
        assert!(!state.frame_in_flight());
        // A skipped blocked tick is also empty and refunded.
        state.report_frame_pending(&[]).unwrap();
        state.try_start_frame().unwrap();
        state.finish_frame(false, &[], false).unwrap();
        assert_eq!(state.plugin_available(), plugin_before);
        assert_eq!(state.page_available("view", "a"), Some(0));

        // Touched blocked page still pays and goes negative while remaining blocked.
        state.report_frame_pending(&[]).unwrap();
        state.try_start_frame().unwrap();
        state
            .finish_frame(true, &[("a".to_owned(), 1)], false)
            .unwrap();
        assert_eq!(state.plugin_available(), plugin_before - 1);
        assert_eq!(state.page_tokens_fixed("view", "a"), Some(-1_000));
        assert_eq!(state.page_available("view", "a"), Some(-1));
        StandardState::advance_clock(&clock, 33);
        assert_eq!(state.page_available("view", "a"), Some(0));
        StandardState::advance_clock(&clock, 1);
        assert_eq!(state.page_available("view", "a"), Some(1));
        state.report_frame_pending(&[]).unwrap();
        let next = state.try_start_frame().unwrap();
        assert_eq!(next["blockedPages"], json!([]));
        state.finish_frame(false, &[], false).unwrap();
    }

    #[test]
    fn plugin_tokens_reserve_pending_dirty_and_render_until_refilled() {
        let (state, clock) = StandardState::manual(0);
        state.set_identity("bilimusic.test", "instance");
        let events = dirty_sink(&state);
        state.open("view", "a").unwrap();
        state.open("view", "b").unwrap();
        for index in 0..119 {
            let page = if index < 60 { "a" } else { "b" };
            render(&state, "view", page);
        }
        assert_eq!(state.plugin_available(), 1);
        state.report_frame_pending(&[]).unwrap();
        let tick = state.try_start_frame().expect("atomic reservation");
        assert_eq!(
            tick["blockedPages"],
            json!([{"page": "a", "generation": 1}])
        );
        assert_eq!(state.plugin_available(), 0);
        assert!(state.report_dirty("a", 1));
        assert!(state.dirty_pending("view", "a"));
        let before = events.lock().unwrap().len();
        state.retry_dispatch();
        assert_eq!(events.lock().unwrap().len(), before);
        state.finish_frame(true, &[], false).unwrap();
        assert_eq!(state.plugin_available(), 0);
        assert!(state.dirty_pending("view", "a"));
        StandardState::advance_clock(&clock, 16);
        state.retry_dispatch();
        assert_eq!(events.lock().unwrap().len(), before);
        StandardState::advance_clock(&clock, 1);
        state.retry_dispatch();
        assert_eq!(events.lock().unwrap().len(), before + 1);
        assert!(state.render_reserved("view", "a"));
        assert_eq!(state.plugin_available(), 1);
    }

    #[test]
    fn forced_frame_failure_keeps_consumed_token_but_clears_in_flight() {
        let (state, _clock) = StandardState::manual(0);
        state.open("view", "a").unwrap();
        state.report_frame_pending(&[]).unwrap();
        state.try_start_frame().unwrap();
        assert_eq!(state.plugin_available(), 119);
        state.fail_frame();
        assert!(!state.frame_in_flight());
        assert!(!state.frame_reserved());
        assert_eq!(state.plugin_available(), 119);
        state.report_frame_pending(&[]).unwrap();
        assert!(state.try_start_frame().is_some());
    }

    #[test]
    fn forged_dirty_frame_and_render_reports_are_rejected_and_counted() {
        let (state, _clock) = StandardState::manual(0);
        state.open("view", "a").unwrap();
        assert!(!state.report_dirty("missing", 1));
        assert!(!state.report_dirty("a", 99));
        state.suspend(Some("view"), "a").unwrap();
        assert!(!state.report_dirty("a", 1));
        assert!(state.report_frame_pending(&[("missing", 1)]).is_err());
        assert!(state.report_frame_pending(&[("a", 1)]).is_err());
        state.resume(Some("view"), "a").unwrap();
        assert!(state.report_frame_pending(&[("a", 2), ("a", 2)]).is_ok());
        let invalid = state.invalid_events();
        assert!(invalid >= 4);
        assert!(!state.validate_call("a", Some(1)));
        assert!(state.validate_call("a", Some(2)));
        state.report_frame_pending(&[]).unwrap();
        state.try_start_frame().unwrap();
        state
            .finish_frame(
                false,
                &[("a".to_owned(), 1), ("missing".to_owned(), 1)],
                false,
            )
            .unwrap();
        assert_eq!(state.forged_touched(), 2);
    }
}
