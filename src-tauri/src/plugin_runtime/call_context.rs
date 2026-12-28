//! Host-owned call context shared by the plugin platform and runtime.
//!
//! Only the Rust host tracks deadlines, interactive pauses and the single
//! terminal outcome for a call. None of these values cross the worker wire.

use super::protocol::CancelReason;
use super::{Outcome, PluginFailure};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

/// Longest cumulative time user-interaction waits may pause a call budget.
///
/// Interaction waits pause the call's own deadline (for example an 8s provider
/// budget) only while the host holds an active user-wait window reported by the
/// frontend (a confirmation dialog or prompt is visible). The frontend resumes
/// the window as soon as the user confirms or cancels; all later processing is
/// counted again. Waits stay bounded by this independent cap so a call cannot
/// escape its overall budget forever. The existing local limits (60s runtime
/// operation, 90s SDK call, 15s timer) remain local safety slices; the 60s
/// runtime deadline and the 90s SDK call limit pause only during that same
/// user-wait window.
pub(crate) const MAX_INTERACTIVE_WAIT: Duration = Duration::from_secs(300);

/// Origin of an internal host call.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum CallOrigin {
    ForegroundContent,
    QueueResolution,
    ExtensionCall,
    PageJob,
}

/// Scheduling class for an ordinary plugin host call or a standard page job.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum PageJobKind {
    /// Page lifecycle control and receipts (`open`, `close`, `ack`, `resync`).
    Control,
    /// Page business work (`state`, `event`, user action `view`).
    Ordinary,
}

/// Stable page identity carried by page jobs inside the host only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PageJobMeta {
    pub page: String,
    pub kind: PageJobKind,
    pub view_id: Option<String>,
}

struct BudgetState {
    /// Reference point for active (unpaused) elapsed time.
    origin: tokio::time::Instant,
    /// Remaining budget frozen while paused, or the full budget before expiry.
    remaining: Duration,
    deadline: Option<tokio::time::Instant>,
    paused_at: Option<tokio::time::Instant>,
    pause_depth: u32,
    paused_total: Duration,
    interactive_waited: Duration,
    interactive_limit: Duration,
}

impl BudgetState {
    fn next_deadline(&self) -> tokio::time::Instant {
        if let Some(paused_at) = self.paused_at {
            let cap = self
                .interactive_limit
                .saturating_sub(self.interactive_waited);
            paused_at + cap
        } else {
            self.deadline
                .unwrap_or_else(|| tokio::time::Instant::now() + self.remaining)
        }
    }

    /// Wall time minus completed and ongoing interactive pauses.
    fn active_elapsed(&self, now: tokio::time::Instant) -> Duration {
        let paused = self.paused_total.saturating_add(
            self.paused_at
                .map(|paused_at| now.saturating_duration_since(paused_at))
                .unwrap_or_default(),
        );
        now.saturating_duration_since(self.origin)
            .saturating_sub(paused)
    }
}

/// Host-side remaining budget with pause accounting for user interaction.
pub(crate) struct CallBudget {
    state: Mutex<BudgetState>,
    changed: watch::Sender<u64>,
}

impl std::fmt::Debug for CallBudget {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("CallBudget")
    }
}

impl CallBudget {
    pub(crate) fn new(remaining: Duration) -> Self {
        Self::with_interactive_limit(remaining, MAX_INTERACTIVE_WAIT)
    }

    pub(crate) fn from_deadline(deadline: tokio::time::Instant) -> Self {
        let now = tokio::time::Instant::now();
        let budget = Self::with_interactive_limit(
            deadline.saturating_duration_since(now),
            MAX_INTERACTIVE_WAIT,
        );
        budget.lock().deadline = Some(deadline);
        budget
    }

    pub(crate) fn with_interactive_limit(remaining: Duration, interactive_limit: Duration) -> Self {
        let (changed, _) = watch::channel(0);
        let now = tokio::time::Instant::now();
        Self {
            state: Mutex::new(BudgetState {
                origin: now,
                remaining,
                deadline: Some(now + remaining),
                paused_at: None,
                pause_depth: 0,
                paused_total: Duration::ZERO,
                interactive_waited: Duration::ZERO,
                interactive_limit,
            }),
            changed,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BudgetState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn notify(&self) {
        self.changed
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub(crate) fn next_deadline(&self) -> tokio::time::Instant {
        self.lock().next_deadline()
    }

    pub(crate) fn is_expired(&self, now: tokio::time::Instant) -> bool {
        now >= self.next_deadline()
    }

    /// Captures the budget's active (unpaused) elapsed time so a local safety
    /// limit can pause together with interactive waits.
    pub(crate) fn active_started(&self) -> Duration {
        let state = self.lock();
        state.active_elapsed(tokio::time::Instant::now())
    }

    /// Deadline for a local safety limit started at `started_active`, measured
    /// in the budget's active time. While the budget is paused the local limit
    /// is paused too; only the interactive wait cap in `next_deadline` bounds
    /// the wait.
    pub(crate) fn local_deadline(
        &self,
        started_active: Duration,
        limit: Duration,
    ) -> Option<tokio::time::Instant> {
        let state = self.lock();
        if state.paused_at.is_some() {
            return None;
        }
        let now = tokio::time::Instant::now();
        let expired = started_active
            .saturating_add(limit)
            .saturating_sub(state.active_elapsed(now));
        Some(now + expired)
    }

    /// Applies a local safety limit (for example `OPERATION_TIMEOUT`) to the
    /// shared deadline without ever extending it.
    pub(crate) fn cap_deadline(&self, limit: tokio::time::Instant) {
        let mut state = self.lock();
        let changed = if let Some(deadline) = state.deadline {
            if limit < deadline {
                state.deadline = Some(limit);
                true
            } else {
                false
            }
        } else {
            let remaining = limit.saturating_duration_since(tokio::time::Instant::now());
            if remaining < state.remaining {
                state.remaining = remaining;
                true
            } else {
                false
            }
        };
        drop(state);
        if changed {
            self.notify();
        }
    }

    /// Pauses the call's deadline while the host waits for a real user action.
    pub(crate) fn pause_interactive(self: &Arc<Self>) -> InteractivePause {
        let now = tokio::time::Instant::now();
        let mut state = self.lock();
        if state.pause_depth == 0 {
            state.remaining = state.deadline.unwrap_or(now).saturating_duration_since(now);
            state.deadline = None;
            state.paused_at = Some(now);
        }
        state.pause_depth += 1;
        drop(state);
        self.notify();
        InteractivePause {
            budget: Arc::clone(self),
        }
    }

    fn resume(&self) {
        let now = tokio::time::Instant::now();
        let mut state = self.lock();
        if state.pause_depth == 0 {
            return;
        }
        state.pause_depth -= 1;
        if state.pause_depth == 0
            && let Some(paused_at) = state.paused_at.take()
        {
            let waited = now.saturating_duration_since(paused_at);
            state.paused_total = state.paused_total.saturating_add(waited);
            state.interactive_waited = state.interactive_waited.saturating_add(waited);
            if state.interactive_waited > state.interactive_limit {
                state.deadline = Some(now);
            } else {
                state.deadline = Some(now + state.remaining);
            }
        }
        drop(state);
        self.notify();
    }

    /// Whether an explicit cancellation recorded at `at` happened before the
    /// effective deadline (including interactive pause extension).
    pub(crate) fn cancel_precedes_deadline(&self, at: tokio::time::Instant) -> bool {
        let state = self.lock();
        if let Some(paused_at) = state.paused_at {
            let cap = paused_at
                + state
                    .interactive_limit
                    .saturating_sub(state.interactive_waited);
            at < cap
        } else {
            state.deadline.is_some_and(|deadline| at < deadline)
        }
    }

    /// Waits until the effective deadline passes, waking on pause/resume.
    pub(crate) async fn wait_expired(&self) {
        let mut changed = self.subscribe();
        loop {
            let deadline = self.next_deadline();
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => {
                    if tokio::time::Instant::now() >= self.next_deadline() {
                        return;
                    }
                }
                result = changed.changed() => {
                    if result.is_err() {
                        return;
                    }
                }
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn pause_depth(&self) -> u32 {
        self.lock().pause_depth
    }

    #[cfg(test)]
    pub(crate) fn interactive_waited(&self) -> Duration {
        self.lock().interactive_waited
    }

    #[cfg(test)]
    pub(crate) fn paused_total(&self) -> Duration {
        self.lock().paused_total
    }
}

#[must_use]
pub(crate) struct InteractivePause {
    budget: Arc<CallBudget>,
}

impl Drop for InteractivePause {
    fn drop(&mut self) {
        self.budget.resume();
    }
}

/// Cloneable cancellation signal owned by the host side of a call.
#[derive(Clone)]
pub(crate) struct CancelToken {
    sender: watch::Sender<bool>,
}

impl CancelToken {
    pub(crate) fn new() -> Self {
        let (sender, _) = watch::channel(false);
        Self { sender }
    }

    pub(crate) fn cancel(&self) {
        self.sender.send_if_modified(|cancelled| {
            if *cancelled {
                false
            } else {
                *cancelled = true;
                true
            }
        });
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        *self.sender.borrow()
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<bool> {
        self.sender.subscribe()
    }
}

fn cancelled_failure() -> PluginFailure {
    PluginFailure::new("cancelled", "插件操作已取消")
}

fn timeout_failure(message: &'static str) -> PluginFailure {
    PluginFailure::new("timeout", message)
}

fn cancel_failure(reason: CancelReason) -> PluginFailure {
    match reason {
        CancelReason::Cancelled => cancelled_failure(),
        CancelReason::Timeout => timeout_failure("插件执行已超时"),
    }
}

struct TerminalEntry {
    outcome: Outcome,
    /// Cancel/timeout classifications may be upgraded by context invalidation;
    /// committed worker results may not.
    provisional: bool,
    cancel_reason: Option<CancelReason>,
}

struct TerminalState {
    cancel_requested_at: Option<tokio::time::Instant>,
    entry: Option<TerminalEntry>,
}

/// Host-owned single terminal result for one call.
///
/// Classification order is fixed inside the lock: context invalidation takes
/// precedence over provisional cancellation/timeout results, an explicit
/// cancellation earlier than the effective deadline is `cancelled`, otherwise
/// an elapsed deadline is `timeout`. Repeated cancel/deadline/return events
/// keep the first terminal result and never depend on `select!` ordering.
pub(crate) struct CallTerminal {
    state: Mutex<TerminalState>,
    changed: watch::Sender<u64>,
}

impl CallTerminal {
    pub(crate) fn new() -> Self {
        let (changed, _) = watch::channel(0);
        Self {
            state: Mutex::new(TerminalState {
                cancel_requested_at: None,
                entry: None,
            }),
            changed,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, TerminalState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn notify(&self) {
        self.changed
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<u64> {
        self.changed.subscribe()
    }

    pub(crate) fn mark_cancel_requested(&self, at: tokio::time::Instant) {
        let mut state = self.lock();
        if state.cancel_requested_at.is_none() {
            state.cancel_requested_at = Some(at);
            drop(state);
            self.notify();
        }
    }

    /// Records an explicit cancel and returns the unique outcome for the call.
    pub(crate) fn cancel(&self, at: tokio::time::Instant, budget: &CallBudget) -> Outcome {
        let mut state = self.lock();
        if state.cancel_requested_at.is_none() {
            state.cancel_requested_at = Some(at);
        }
        let created = if state.entry.is_none() {
            let cancel_at = state.cancel_requested_at.unwrap_or(at);
            let reason = if budget.cancel_precedes_deadline(cancel_at) {
                CancelReason::Cancelled
            } else {
                CancelReason::Timeout
            };
            state.entry = Some(TerminalEntry {
                outcome: Err(cancel_failure(reason)),
                provisional: true,
                cancel_reason: Some(reason),
            });
            true
        } else {
            false
        };
        let outcome = state
            .entry
            .as_ref()
            .map(|entry| entry.outcome.clone())
            .unwrap_or_else(|| Err(cancelled_failure()));
        drop(state);
        if created {
            self.notify();
        }
        outcome
    }

    /// Classifies an elapsed deadline against any earlier explicit cancel.
    pub(crate) fn deadline(&self, budget: &CallBudget) -> Outcome {
        let mut state = self.lock();
        let created = if state.entry.is_none() {
            let deadline = budget.next_deadline();
            let reason = if state
                .cancel_requested_at
                .is_some_and(|cancel_at| cancel_at < deadline)
            {
                CancelReason::Cancelled
            } else {
                CancelReason::Timeout
            };
            state.entry = Some(TerminalEntry {
                outcome: Err(cancel_failure(reason)),
                provisional: true,
                cancel_reason: Some(reason),
            });
            true
        } else {
            false
        };
        let outcome = state
            .entry
            .as_ref()
            .map(|entry| entry.outcome.clone())
            .unwrap_or_else(|| Err(timeout_failure("插件执行已超时")));
        drop(state);
        if created {
            self.notify();
        }
        outcome
    }

    /// Commits a worker result unless the call already has a terminal result;
    /// late results are discarded.
    pub(crate) fn commit(&self, outcome: Outcome) -> Outcome {
        let mut state = self.lock();
        let created = if state.entry.is_none() {
            state.entry = Some(TerminalEntry {
                outcome: outcome.clone(),
                provisional: false,
                cancel_reason: None,
            });
            true
        } else {
            false
        };
        let final_outcome = state
            .entry
            .as_ref()
            .map(|entry| entry.outcome.clone())
            .unwrap_or(outcome);
        drop(state);
        if created {
            self.notify();
        }
        final_outcome
    }

    /// Context invalidation (account/auth/instance/registration change) wins
    /// over provisional cancel/timeout classifications.
    pub(crate) fn invalidate(&self, failure: PluginFailure) -> Outcome {
        let mut state = self.lock();
        let changed = if state.entry.as_ref().is_none_or(|entry| entry.provisional) {
            state.entry = Some(TerminalEntry {
                outcome: Err(failure),
                provisional: false,
                cancel_reason: None,
            });
            true
        } else {
            false
        };
        let outcome = state
            .entry
            .as_ref()
            .map(|entry| entry.outcome.clone())
            .unwrap_or_else(|| Err(PluginFailure::disconnected()));
        drop(state);
        if changed {
            self.notify();
        }
        outcome
    }

    pub(crate) fn result(&self) -> Option<Outcome> {
        self.lock()
            .entry
            .as_ref()
            .map(|entry| entry.outcome.clone())
    }

    pub(crate) fn cancel_reason(&self) -> Option<CancelReason> {
        self.lock()
            .entry
            .as_ref()
            .and_then(|entry| entry.cancel_reason)
    }
}

/// Internal per-call context. Never serialized into plugin payloads.
#[derive(Clone)]
pub(crate) struct CallContext {
    pub request_id: String,
    pub chain_id: String,
    pub parent_id: Option<String>,
    pub origin: CallOrigin,
    pub page_job: Option<PageJobMeta>,
    pub account: Option<String>,
    pub grant_fingerprint: Option<String>,
    pub budget: Arc<CallBudget>,
    pub terminal: Arc<CallTerminal>,
    pub cancel: CancelToken,
    /// Bounded list of visited instance references reserved for future
    /// wait-cycle detection; no cycle detection is performed in this phase.
    pub hops: Vec<String>,
}

impl CallContext {
    pub(crate) fn new(
        request_id: impl Into<String>,
        origin: CallOrigin,
        budget: Arc<CallBudget>,
    ) -> Self {
        let request_id = request_id.into();
        Self {
            chain_id: request_id.clone(),
            request_id,
            parent_id: None,
            origin,
            page_job: None,
            account: None,
            grant_fingerprint: None,
            budget,
            terminal: Arc::new(CallTerminal::new()),
            cancel: CancelToken::new(),
            hops: Vec::new(),
        }
    }

    pub(crate) fn with_page_job(mut self, page: impl Into<String>, kind: PageJobKind) -> Self {
        self.page_job = Some(PageJobMeta {
            page: page.into(),
            kind,
            view_id: None,
        });
        self
    }

    pub(crate) fn with_page_view(mut self, view_id: impl Into<String>) -> Self {
        if let Some(meta) = self.page_job.as_mut() {
            meta.view_id = Some(view_id.into());
        }
        self
    }

    pub(crate) fn with_cancel(mut self, cancel: CancelToken) -> Self {
        self.cancel = cancel;
        self
    }

    pub(crate) fn with_terminal(mut self, terminal: Arc<CallTerminal>) -> Self {
        self.terminal = terminal;
        self
    }

    pub(crate) fn with_account(mut self, account: Option<String>) -> Self {
        self.account = account;
        self
    }

    pub(crate) fn with_grant_fingerprint(mut self, fingerprint: Option<String>) -> Self {
        self.grant_fingerprint = fingerprint;
        self
    }

    /// Re-validates the account/authorization snapshot bound at entry.
    pub(crate) fn validate_binding(
        &self,
        account: &str,
        auth_version: Option<&str>,
    ) -> Result<(), PluginFailure> {
        if self
            .account
            .as_deref()
            .is_some_and(|bound| bound != account)
        {
            return Err(PluginFailure::new("stale_context", "插件调用账号已切换"));
        }
        if let (Some(bound), Some(current)) = (self.grant_fingerprint.as_deref(), auth_version)
            && bound != current
        {
            return Err(PluginFailure::new("stale_context", "插件授权已变更"));
        }
        Ok(())
    }
}

impl std::fmt::Debug for CallContext {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CallContext")
            .field("request_id", &self.request_id)
            .field("chain_id", &self.chain_id)
            .field("parent_id", &self.parent_id)
            .field("origin", &self.origin)
            .field("page_job", &self.page_job)
            .field("account", &self.account)
            .field("grant_fingerprint", &self.grant_fingerprint)
            .field("hops", &self.hops)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::Instant;

    #[test]
    fn interactive_pause_freezes_and_resumes_remaining_budget() {
        let budget = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_millis(80),
            Duration::from_secs(1),
        ));
        let original = budget.next_deadline();
        let pause = budget.pause_interactive();
        assert_eq!(budget.pause_depth(), 1);
        let frozen = budget.next_deadline();
        assert!(frozen >= original);
        // A nested pause keeps a single pause window.
        let nested = budget.pause_interactive();
        assert_eq!(budget.pause_depth(), 2);
        drop(pause);
        assert_eq!(budget.pause_depth(), 1);
        assert!(budget.next_deadline() >= frozen);
        drop(nested);
        assert_eq!(budget.pause_depth(), 0);
        assert!(budget.paused_total() >= Duration::ZERO);
        assert!(budget.interactive_waited() >= Duration::ZERO);
        assert!(budget.next_deadline() > original);
    }

    #[tokio::test]
    async fn interactive_wait_is_bounded_by_the_independent_cap() {
        let budget = Arc::new(CallBudget::with_interactive_limit(
            Duration::from_secs(10),
            Duration::from_millis(30),
        ));
        let pause = budget.pause_interactive();
        tokio::time::timeout(Duration::from_millis(200), budget.wait_expired())
            .await
            .expect("interactive cap should expire");
        assert!(budget.is_expired(Instant::now()));
        assert!(budget.interactive_waited() < Duration::from_millis(30));
        drop(pause);
        assert!(budget.is_expired(Instant::now()));
    }

    #[tokio::test]
    async fn budget_cap_never_extends_deadline() {
        let budget = CallBudget::new(Duration::from_millis(500));
        let deadline = budget.next_deadline();
        budget.cap_deadline(deadline + Duration::from_secs(5));
        assert_eq!(budget.next_deadline(), deadline);
        let earlier = deadline - Duration::from_millis(100);
        budget.cap_deadline(earlier);
        assert_eq!(budget.next_deadline(), earlier);
    }

    #[test]
    fn terminal_classifies_cancel_before_deadline_as_cancelled() {
        let budget = CallBudget::new(Duration::from_secs(10));
        let terminal = CallTerminal::new();
        let outcome = terminal.cancel(Instant::now(), &budget);
        assert_eq!(outcome.unwrap_err().code, "cancelled");
        assert_eq!(terminal.cancel_reason(), Some(CancelReason::Cancelled));
        // Repeated cancellations keep the first terminal result.
        let repeated = terminal.cancel(Instant::now(), &budget);
        assert_eq!(repeated.unwrap_err().code, "cancelled");
    }

    #[test]
    fn terminal_classifies_elapsed_deadline_as_timeout() {
        let budget = CallBudget::new(Duration::from_millis(0));
        let terminal = CallTerminal::new();
        let outcome = terminal.deadline(&budget);
        assert_eq!(outcome.unwrap_err().code, "timeout");
        assert_eq!(terminal.cancel_reason(), Some(CancelReason::Timeout));
    }

    #[test]
    fn terminal_prefers_earlier_cancel_over_elapsed_deadline_and_vice_versa() {
        let earlier_cancel = CallTerminal::new();
        earlier_cancel.mark_cancel_requested(Instant::now() - Duration::from_millis(1));
        let short = CallBudget::new(Duration::from_millis(0));
        assert_eq!(
            earlier_cancel.deadline(&short).unwrap_err().code,
            "cancelled"
        );

        let late_cancel = CallTerminal::new();
        let budget = CallBudget::new(Duration::from_millis(0));
        let now = Instant::now();
        late_cancel.mark_cancel_requested(now + Duration::from_millis(1));
        assert_eq!(late_cancel.deadline(&budget).unwrap_err().code, "timeout");
        assert_eq!(
            late_cancel
                .cancel(now + Duration::from_millis(2), &budget)
                .unwrap_err()
                .code,
            "timeout"
        );
    }

    #[test]
    fn terminal_commits_one_result_and_discards_late_values() {
        let terminal = CallTerminal::new();
        let committed = terminal.commit(Ok(serde_json::json!({"ok": true})));
        assert!(committed.is_ok());
        let budget = CallBudget::new(Duration::from_secs(1));
        let late = terminal.commit(Ok(serde_json::json!("late")));
        assert_eq!(late.unwrap(), serde_json::json!({"ok": true}));
        let cancel = terminal.cancel(Instant::now(), &budget);
        assert_eq!(cancel.unwrap(), serde_json::json!({"ok": true}));
    }

    #[test]
    fn context_invalidation_wins_over_provisional_cancel_but_not_commit() {
        let budget = CallBudget::new(Duration::from_secs(10));
        let terminal = CallTerminal::new();
        assert_eq!(
            terminal.cancel(Instant::now(), &budget).unwrap_err().code,
            "cancelled"
        );
        let invalid = terminal.invalidate(PluginFailure::new("stale_context", "实例已切换"));
        assert_eq!(invalid.unwrap_err().code, "stale_context");

        let committed = CallTerminal::new();
        let _ = committed.commit(Ok(serde_json::json!("done")));
        assert!(
            committed
                .invalidate(PluginFailure::new("stale_context", "实例已切换"))
                .is_ok()
        );
    }

    #[test]
    fn cancel_token_is_idempotent() {
        let token = CancelToken::new();
        assert!(!token.is_cancelled());
        token.cancel();
        token.cancel();
        assert!(token.is_cancelled());
    }
}
