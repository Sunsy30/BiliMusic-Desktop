//! Host-side registry for standard page one-shot timers.
//!
//! A timer counts as active from registration until its callback execution
//! completes or the page/plugin revokes it. Due callbacks enter the page queue
//! as ordinary page jobs, separate from the serial logic queue and reserved
//! control slots. When ordinary page capacity is full the entry stays due and
//! keeps counting against the page and plugin quotas until capacity frees.

use super::schedule::{PageQueue, QueuePushError};
use super::{
    CallBudget, CallContext, CallOrigin, CallTerminal, CancelToken, Execution, OPERATION_TIMEOUT,
    Outcome, PageJobKind,
};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

pub(super) const MAX_TIMER_DELAY_MS: u64 = 15_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PageStatus {
    Active,
    Suspended,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TimerPhase {
    Pending,
    Due,
    Dispatched,
}

struct TimerEntry {
    page: String,
    id: u64,
    deadline: tokio::time::Instant,
    owner: u64,
    sequence: u64,
    phase: TimerPhase,
    cancel: CancelToken,
    /// Keeps the queued timer job's caller alive and lets the page queue prune
    /// the entry when it is revoked before dispatch.
    receiver: Option<oneshot::Receiver<Outcome>>,
}

struct TimerState {
    closed: bool,
    pages: HashMap<String, PageStatus>,
    timers: HashMap<(String, u64), TimerEntry>,
    next_sequence: u64,
    next_request: u64,
}

impl TimerState {
    fn clear_page(&mut self, page: &str) -> Vec<TimerEntry> {
        let keys: Vec<(String, u64)> = self
            .timers
            .keys()
            .filter(|(key_page, _)| key_page == page)
            .cloned()
            .collect();
        let mut removed = Vec::with_capacity(keys.len());
        for key in keys {
            if let Some(entry) = self.timers.remove(&key) {
                removed.push(entry);
            }
        }
        removed
    }
}

pub(super) struct TimerHub {
    state: Mutex<TimerState>,
}

impl TimerHub {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(TimerState {
                closed: false,
                pages: HashMap::new(),
                timers: HashMap::new(),
                next_sequence: 0,
                next_request: 0,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, TimerState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn cancel_removed(removed: Vec<TimerEntry>) {
        for entry in removed {
            entry.cancel.cancel();
        }
    }

    pub(super) fn activate_page(&self, page: &str) -> bool {
        let mut state = self.lock();
        if state.closed || state.pages.contains_key(page) {
            return false;
        }
        state.pages.insert(page.to_owned(), PageStatus::Active);
        true
    }

    /// Resumes a suspended page or keeps an active page active. A late state
    /// or event for an already closed page must not reopen it; only a fresh
    /// open may register a closed page again.
    pub(super) fn resume_page(&self, page: &str) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        match state.pages.get(page) {
            None => {}
            Some(PageStatus::Suspended) => {
                state.pages.insert(page.to_owned(), PageStatus::Active);
            }
            Some(PageStatus::Active) => {}
        }
    }

    pub(super) fn page_is_closed(&self, page: &str) -> bool {
        let state = self.lock();
        state.closed || !state.pages.contains_key(page)
    }

    pub(super) fn suspend_page(&self, page: &str) {
        let removed = {
            let mut state = self.lock();
            if state.closed || !state.pages.contains_key(page) {
                return;
            }
            let removed = state.clear_page(page);
            state.pages.insert(page.to_owned(), PageStatus::Suspended);
            removed
        };
        Self::cancel_removed(removed);
    }

    pub(super) fn close_page(&self, page: &str) {
        let removed = {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            let removed = state.clear_page(page);
            state.pages.remove(page);
            removed
        };
        Self::cancel_removed(removed);
    }

    pub(super) fn close_all(&self) {
        let removed = {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.closed = true;
            state.pages.clear();
            state.timers.drain().map(|(_, entry)| entry).collect()
        };
        Self::cancel_removed(removed);
    }

    pub(super) fn register(
        &self,
        page: &str,
        id: u64,
        delay_ms: u64,
        owner: u64,
    ) -> Result<(), ()> {
        if id == 0 || delay_ms > MAX_TIMER_DELAY_MS {
            return Err(());
        }
        let deadline = tokio::time::Instant::now() + Duration::from_millis(delay_ms);
        let mut state = self.lock();
        if state.closed || state.pages.get(page) != Some(&PageStatus::Active) {
            return Ok(());
        }
        let key = (page.to_owned(), id);
        if state.timers.len() >= 32
            || state.timers.values().filter(|t| t.page == page).count() >= 16
            || state.timers.contains_key(&key)
        {
            return Err(());
        }
        let sequence = state.next_sequence;
        state.next_sequence = state.next_sequence.wrapping_add(1);
        state.timers.insert(
            key,
            TimerEntry {
                page: page.to_owned(),
                id,
                deadline,
                owner,
                sequence,
                phase: TimerPhase::Pending,
                cancel: CancelToken::new(),
                receiver: None,
            },
        );
        Ok(())
    }

    pub(super) fn cancel_invocation(&self, owner: u64) {
        let removed = {
            let mut state = self.lock();
            state
                .timers
                .extract_if(|_, timer| timer.owner == owner)
                .map(|(_, timer)| timer)
                .collect()
        };
        Self::cancel_removed(removed);
    }

    // Retain the caller until the transport has drained the Return frame,
    // even if JS has already released quota for a settled callback.
    pub(super) fn take_receiver(&self, page: &str, id: u64) -> Option<oneshot::Receiver<Outcome>> {
        self.lock()
            .timers
            .get_mut(&(page.to_owned(), id))?
            .receiver
            .take()
    }

    pub(super) fn clear(&self, page: &str, id: u64) {
        let removed = self.lock().timers.remove(&(page.to_owned(), id));
        if let Some(entry) = removed {
            entry.cancel.cancel();
        }
    }

    /// Releases a timer whose dispatched job has finished (or was rejected
    /// before spawn). Revocation paths already removed it.
    pub(super) fn finish(&self, page: &str, id: u64) {
        let _ = self.lock().timers.remove(&(page.to_owned(), id));
    }

    pub(super) fn next_deadline(&self) -> Option<tokio::time::Instant> {
        let state = self.lock();
        if state.closed {
            return None;
        }
        state
            .timers
            .values()
            .filter(|entry| entry.phase == TimerPhase::Pending)
            .map(|entry| entry.deadline)
            .min()
    }

    pub(super) fn dispatch_due(self: &Arc<Self>, queue: &Arc<PageQueue>) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        let now = tokio::time::Instant::now();
        let mut due: Vec<((String, u64), tokio::time::Instant, u64)> = Vec::new();
        for (key, entry) in state.timers.iter_mut() {
            if entry.phase == TimerPhase::Pending && entry.deadline <= now {
                entry.phase = TimerPhase::Due;
            }
            if entry.phase == TimerPhase::Due {
                due.push((key.clone(), entry.deadline, entry.sequence));
            }
        }
        due.sort_by_key(|(_, deadline, sequence)| (*deadline, *sequence));
        for (key, _, _) in due {
            let (page, id, cancel) = {
                let Some(entry) = state.timers.get(&key) else {
                    continue;
                };
                if entry.phase != TimerPhase::Due {
                    continue;
                }
                if state.pages.get(&entry.page) != Some(&PageStatus::Active) {
                    let removed = state.timers.remove(&key);
                    if let Some(entry) = removed {
                        entry.cancel.cancel();
                    }
                    continue;
                }
                (entry.page.clone(), entry.id, entry.cancel.clone())
            };
            state.next_request = state.next_request.wrapping_add(1);
            let request_id = format!("standard-timer:{page}:{id}:{}", state.next_request);
            let budget = Arc::new(CallBudget::new(OPERATION_TIMEOUT));
            let context = CallContext::new(request_id, CallOrigin::PageJob, budget)
                .with_page_job(page.clone(), PageJobKind::Ordinary)
                .with_cancel(cancel)
                .with_terminal(Arc::new(CallTerminal::new()));
            let (completion, receiver) = oneshot::channel();
            let execution = Execution {
                method: "$standard".to_owned(),
                args: json!({"page": page, "message": {"kind": "timer", "id": id}}),
                completion,
                queued_at: std::time::Instant::now(),
                context,
                operation_id: None,
            };
            match queue.try_push(execution, page, PageJobKind::Ordinary) {
                Ok(()) => {
                    if let Some(entry) = state.timers.get_mut(&key)
                        && entry.phase == TimerPhase::Due
                    {
                        entry.phase = TimerPhase::Dispatched;
                        entry.receiver = Some(receiver);
                    } else {
                        drop(receiver);
                    }
                }
                Err(QueuePushError::Full) => {
                    // Keep the entry due (and counted) until a page ordinary
                    // slot frees up; other pages' due timers may still fit.
                }
                Err(QueuePushError::Closed) => {
                    state.closed = true;
                    let removed: Vec<TimerEntry> =
                        state.timers.drain().map(|(_, entry)| entry).collect();
                    drop(state);
                    Self::cancel_removed(removed);
                    return;
                }
            }
        }
    }

    pub(super) fn active_timer_count(&self) -> usize {
        self.lock().timers.len()
    }

    #[cfg(test)]
    pub(super) fn counts(&self) -> (usize, usize) {
        let state = self.lock();
        (state.timers.len(), state.pages.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn suspend_and_close_cancel_due_timers_and_ignore_stale_frames() {
        let hub = Arc::new(TimerHub::new());
        hub.activate_page("p1");
        hub.register("p1", 1, 0, 1).unwrap();
        hub.register("p1", 2, 10, 1).unwrap();
        assert_eq!(hub.counts(), (2, 1));
        hub.dispatch_due(&Arc::new(PageQueue::new()));
        assert_eq!(hub.counts().0, 2);
        hub.suspend_page("p1");
        assert_eq!(hub.counts(), (0, 1));
        // Stale frames from a suspended page do not register new timers.
        hub.register("p1", 3, 0, 1).unwrap();
        assert_eq!(hub.counts().0, 0);
        assert!(!hub.activate_page("p1"));
        hub.resume_page("p1");
        hub.register("p1", 4, 0, 1).unwrap();
        hub.close_page("p1");
        assert_eq!(hub.counts().0, 0);
        // Suspend after close must not reopen the page.
        hub.suspend_page("p1");
        hub.register("p1", 5, 0, 1).unwrap();
        assert_eq!(hub.counts().0, 0);
    }

    #[tokio::test]
    async fn quotas_and_cancellation_are_scoped_and_closed_pages_are_forgotten() {
        let hub = TimerHub::new();
        for page in ["a", "b", "c"] {
            hub.activate_page(page);
        }
        for id in 1..=16 {
            hub.register("a", id, 0, 10).unwrap();
            hub.register("b", id, 0, 11).unwrap();
        }
        assert!(hub.register("c", 17, 0, 12).is_err());
        hub.cancel_invocation(10);
        assert_eq!(hub.counts(), (16, 3));
        assert!(hub.register("b", 17, 0, 12).is_err());
        hub.register("a", 17, 0, 12).unwrap();
        for page in ["a", "b", "c"] {
            hub.close_page(page);
            hub.suspend_page(page);
            hub.resume_page(page);
            assert!(hub.page_is_closed(page));
        }
        assert_eq!(hub.counts(), (0, 0));
    }

    #[tokio::test]
    async fn full_page_queue_keeps_due_timer_counted_until_capacity_frees() {
        let hub = Arc::new(TimerHub::new());
        hub.activate_page("p1");
        hub.register("p1", 1, 0, 1).unwrap();
        let queue = Arc::new(PageQueue::new());
        // Fill the page's ordinary reservation slots with revoked executions;
        // their closed receivers are pruned only when capacity is checked, so
        // keep live ones queued instead by pushing and retaining receivers.
        let mut receivers = Vec::new();
        for _ in 0..6 {
            let (completion, receiver) = oneshot::channel();
            let budget = Arc::new(CallBudget::new(OPERATION_TIMEOUT));
            let context = CallContext::new(
                uuid::Uuid::new_v4().to_string(),
                CallOrigin::PageJob,
                budget,
            )
            .with_page_job("p1", PageJobKind::Ordinary);
            let execution = Execution {
                method: "view".to_owned(),
                args: json!({}),
                completion,
                queued_at: std::time::Instant::now(),
                context,
                operation_id: None,
            };
            assert!(
                queue
                    .try_push(execution, "p1".to_owned(), PageJobKind::Ordinary)
                    .is_ok()
            );
            receivers.push(receiver);
        }
        hub.dispatch_due(&queue);
        // Still counted while waiting for ordinary page capacity.
        assert_eq!(hub.counts().0, 1);
        assert_eq!(queue.reserved_ordinary(), 6);
        // Releasing one ordinary slot lets the due timer enter the page queue.
        let (_, permit) = queue.recv().await.unwrap();
        drop(permit);
        assert_eq!(queue.reserved_ordinary(), 5);
        hub.dispatch_due(&queue);
        assert_eq!(queue.reserved_ordinary(), 6);
        assert_eq!(hub.counts().0, 1);
        // Clear revokes the queued timer immediately.
        hub.clear("p1", 1);
        assert_eq!(hub.counts().0, 0);
        drop(receivers);
    }
}
