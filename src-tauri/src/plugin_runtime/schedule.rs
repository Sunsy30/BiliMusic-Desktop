//! Bounded single-queue FIFO scheduling for one serial QuickJS instance.
//!
//! Every plugin invocation (`command`, `event`, provider extension, tool,
//! activation view or standard call) enters the same bounded queue and runs in
//! strict arrival order. A running invocation owns the QuickJS instance until it
//! finishes, is cancelled or times out; there is no priority class, fairness
//! burst or runtime reordering.
//!
//! The trimmed queue is retained instead of `tokio::sync::mpsc` so a waiter
//! cancelled while still queued releases its capacity immediately: `try_push`
//! prunes entries whose completion receiver was dropped before checking the
//! bound. Overload recovery therefore does not wait for the active invocation
//! to finish. The worker task owns `QueueCloseGuard` to close the queue and wake
//! waiters even when the task exits through a panic.

use super::Execution;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, watch};

pub(crate) enum QueuePushError {
    Full,
    Closed,
}

struct QueueState {
    items: VecDeque<Execution>,
    closed: bool,
}

pub(crate) struct ExecutionQueue {
    capacity: usize,
    state: Mutex<QueueState>,
    wake: Notify,
    closed: watch::Sender<bool>,
}

impl ExecutionQueue {
    pub(crate) fn new(capacity: usize) -> Self {
        let (closed, _) = watch::channel(false);
        Self {
            capacity,
            state: Mutex::new(QueueState {
                items: VecDeque::new(),
                closed: false,
            }),
            wake: Notify::new(),
            closed,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    pub(crate) fn try_push(&self, execution: Execution) -> Result<(), QueuePushError> {
        {
            let mut state = self.lock();
            if state.closed {
                return Err(QueuePushError::Closed);
            }
            // A dropped caller never needs its queued result; reclaim the slot
            // before reporting overload so recovery does not wait for dequeue.
            state.items.retain(|queued| !queued.completion.is_closed());
            if state.items.len() >= self.capacity {
                return Err(QueuePushError::Full);
            }
            state.items.push_back(execution);
        }
        self.wake.notify_one();
        Ok(())
    }

    pub(crate) async fn recv(&self) -> Option<Execution> {
        let mut closed = self.closed.subscribe();
        loop {
            {
                let mut state = self.lock();
                if let Some(execution) = state.items.pop_front() {
                    return Some(execution);
                }
                if state.closed {
                    return None;
                }
            }
            tokio::select! {
                _ = self.wake.notified() => {}
                result = closed.changed() => {
                    if result.is_err() || *closed.borrow() {
                        return None;
                    }
                }
            }
        }
    }

    pub(crate) fn close(&self) {
        {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.closed = true;
            state.items.clear();
        }
        // `send` drops the value when there are no receivers yet, which would
        // leave late subscribers waiting forever. Update the watch value even
        // before the first worker/waiter subscribes.
        self.closed.send_replace(true);
        self.wake.notify_waiters();
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.lock().closed
    }

    pub(crate) async fn closed(&self) {
        let mut closed = self.closed.subscribe();
        let _ = closed.wait_for(|closed| *closed).await;
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.lock().items.len()
    }
}

/// Per-plugin quotas for the separate standard-page job queue.
pub(crate) const PAGE_QUEUE_CAPACITY: usize = 32;
pub(crate) const PAGE_ORDINARY_LIMIT: usize = 24;
pub(crate) const PAGE_CAPACITY: usize = 8;
pub(crate) const PAGE_ORDINARY_PER_PAGE: usize = 6;
const PAGE_CONTROL_BURST: usize = 8;

use super::call_context::PageJobKind;
use std::collections::HashMap;

#[derive(Default, Clone, Copy)]
struct PageReserved {
    total: usize,
    ordinary: usize,
}

struct PageEntry {
    execution: Execution,
    permit: PagePermit,
}

#[derive(Default)]
struct PageBuckets {
    control: VecDeque<PageEntry>,
    ordinary: VecDeque<PageEntry>,
}

impl PageBuckets {
    fn is_empty(&self) -> bool {
        self.control.is_empty() && self.ordinary.is_empty()
    }
}

struct PageState {
    buckets: HashMap<String, PageBuckets>,
    order: VecDeque<String>,
    reserved: HashMap<String, PageReserved>,
    reserved_total: usize,
    reserved_ordinary: usize,
    control_streak: usize,
    closed: bool,
}

/// Bounded page-job queue with per-page round-robin fairness and control
/// capacity reserved across the plugin and per page.
pub(crate) struct PageQueue {
    state: Mutex<PageState>,
    wake: Notify,
    closed: watch::Sender<bool>,
}

/// Keeps one accepted page-job slot accounted until the worker drops the
/// execution (completed, cancelled, skipped, or pruned while queued).
pub(crate) struct PagePermit {
    queue: Arc<PageQueue>,
    page: String,
    kind: PageJobKind,
    armed: bool,
}

impl Drop for PagePermit {
    fn drop(&mut self) {
        if self.armed {
            self.queue.release(&self.page, self.kind);
        }
    }
}

impl PageQueue {
    pub(crate) fn new() -> Self {
        let (closed, _) = watch::channel(false);
        Self {
            state: Mutex::new(PageState {
                buckets: HashMap::new(),
                order: VecDeque::new(),
                reserved: HashMap::new(),
                reserved_total: 0,
                reserved_ordinary: 0,
                control_streak: 0,
                closed: false,
            }),
            wake: Notify::new(),
            closed,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PageState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn decrement(state: &mut PageState, page: &str, kind: PageJobKind) {
        state.reserved_total = state.reserved_total.saturating_sub(1);
        if kind == PageJobKind::Ordinary {
            state.reserved_ordinary = state.reserved_ordinary.saturating_sub(1);
        }
        if let Some(entry) = state.reserved.get_mut(page) {
            entry.total = entry.total.saturating_sub(1);
            if kind == PageJobKind::Ordinary {
                entry.ordinary = entry.ordinary.saturating_sub(1);
            }
            if entry.total == 0 {
                state.reserved.remove(page);
            }
        }
    }

    fn release(&self, page: &str, kind: PageJobKind) {
        let mut state = self.lock();
        Self::decrement(&mut state, page, kind);
    }

    fn prune_locked(state: &mut PageState) -> Vec<PageEntry> {
        let mut removed = Vec::new();
        let pages: Vec<String> = state.buckets.keys().cloned().collect();
        for page in pages {
            let mut control_dropped = 0usize;
            let mut ordinary_dropped = 0usize;
            {
                let Some(bucket) = state.buckets.get_mut(&page) else {
                    continue;
                };
                fn retain(
                    queue: &mut VecDeque<PageEntry>,
                    removed: &mut Vec<PageEntry>,
                    dropped: &mut usize,
                ) {
                    let mut kept = VecDeque::with_capacity(queue.len());
                    while let Some(mut entry) = queue.pop_front() {
                        if entry.execution.completion.is_closed() {
                            entry.permit.armed = false;
                            *dropped += 1;
                            removed.push(entry);
                        } else {
                            kept.push_back(entry);
                        }
                    }
                    *queue = kept;
                }
                let mut control_dropped_ref = &mut control_dropped;
                let mut ordinary_dropped_ref = &mut ordinary_dropped;
                retain(&mut bucket.control, &mut removed, &mut control_dropped_ref);
                retain(
                    &mut bucket.ordinary,
                    &mut removed,
                    &mut ordinary_dropped_ref,
                );
            }
            for _ in 0..control_dropped {
                Self::decrement(state, &page, PageJobKind::Control);
            }
            for _ in 0..ordinary_dropped {
                Self::decrement(state, &page, PageJobKind::Ordinary);
            }
            if state.buckets.get(&page).is_some_and(PageBuckets::is_empty) {
                state.buckets.remove(&page);
                state.order.retain(|queued| queued != &page);
            }
        }
        removed
    }

    pub(crate) fn try_push(
        self: &Arc<Self>,
        execution: Execution,
        page: String,
        kind: PageJobKind,
    ) -> Result<(), QueuePushError> {
        let mut removed = Vec::new();
        let outcome = {
            let mut state = self.lock();
            if state.closed {
                Err(QueuePushError::Closed)
            } else {
                removed.extend(Self::prune_locked(&mut state));
                let page_reserved = state.reserved.get(&page).copied().unwrap_or_default();
                let over_page = page_reserved.total >= PAGE_CAPACITY
                    || (kind == PageJobKind::Ordinary
                        && page_reserved.ordinary >= PAGE_ORDINARY_PER_PAGE);
                let over_plugin = state.reserved_total >= PAGE_QUEUE_CAPACITY
                    || (kind == PageJobKind::Ordinary
                        && state.reserved_ordinary >= PAGE_ORDINARY_LIMIT);
                if over_page || over_plugin {
                    Err(QueuePushError::Full)
                } else {
                    state.reserved_total += 1;
                    if kind == PageJobKind::Ordinary {
                        state.reserved_ordinary += 1;
                    }
                    let reserved = state.reserved.entry(page.clone()).or_default();
                    reserved.total += 1;
                    if kind == PageJobKind::Ordinary {
                        reserved.ordinary += 1;
                    }
                    let permit = PagePermit {
                        queue: Arc::clone(self),
                        page: page.clone(),
                        kind,
                        armed: true,
                    };
                    let bucket = state.buckets.entry(page.clone()).or_default();
                    let entry = PageEntry { execution, permit };
                    match kind {
                        PageJobKind::Control => bucket.control.push_back(entry),
                        PageJobKind::Ordinary => bucket.ordinary.push_back(entry),
                    }
                    if !state.order.iter().any(|queued| queued == &page) {
                        state.order.push_back(page);
                    }
                    Ok(())
                }
            }
        };
        drop(removed);
        if outcome.is_ok() {
            self.wake.notify_one();
        }
        outcome
    }

    fn pop_locked(state: &mut PageState) -> Option<(Execution, PagePermit)> {
        let has_control = state
            .buckets
            .values()
            .any(|bucket| !bucket.control.is_empty());
        let has_ordinary = state
            .buckets
            .values()
            .any(|bucket| !bucket.ordinary.is_empty());
        let choose_control =
            has_control && (state.control_streak < PAGE_CONTROL_BURST || !has_ordinary);
        if !choose_control && !has_ordinary {
            return None;
        }
        let kind = if choose_control {
            PageJobKind::Control
        } else {
            PageJobKind::Ordinary
        };
        let position = state.order.iter().position(|page| {
            state.buckets.get(page).is_some_and(|bucket| match kind {
                PageJobKind::Control => !bucket.control.is_empty(),
                PageJobKind::Ordinary => !bucket.ordinary.is_empty(),
            })
        })?;
        let page = state.order.remove(position)?;
        let entry = {
            let bucket = state.buckets.get_mut(&page)?;
            match kind {
                PageJobKind::Control => bucket.control.pop_front(),
                PageJobKind::Ordinary => bucket.ordinary.pop_front(),
            }?
        };
        if state.buckets.get(&page).is_some_and(PageBuckets::is_empty) {
            state.buckets.remove(&page);
        } else {
            state.order.push_back(page);
        }
        state.control_streak = if kind == PageJobKind::Control {
            state.control_streak.saturating_add(1)
        } else {
            0
        };
        Some((entry.execution, entry.permit))
    }

    pub(crate) async fn recv(&self) -> Option<(Execution, PagePermit)> {
        let mut closed = self.closed.subscribe();
        loop {
            let removed = {
                let mut state = self.lock();
                let removed = Self::prune_locked(&mut state);
                if let Some(result) = Self::pop_locked(&mut state) {
                    drop(state);
                    drop(removed);
                    return Some(result);
                }
                if state.closed {
                    drop(state);
                    drop(removed);
                    return None;
                }
                removed
            };
            drop(removed);
            tokio::select! {
                _ = self.wake.notified() => {}
                result = closed.changed() => {
                    if result.is_err() || *closed.borrow() {
                        return None;
                    }
                }
            }
        }
    }

    pub(crate) fn close(&self) {
        let removed = {
            let mut state = self.lock();
            if state.closed {
                return;
            }
            state.closed = true;
            let mut removed = Vec::new();
            for (_, mut bucket) in state.buckets.drain() {
                removed.extend(bucket.control.drain(..));
                removed.extend(bucket.ordinary.drain(..));
            }
            state.order.clear();
            removed
        };
        drop(removed);
        self.closed.send_replace(true);
        self.wake.notify_waiters();
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.lock().closed
    }

    pub(crate) async fn closed(&self) {
        let mut closed = self.closed.subscribe();
        let _ = closed.wait_for(|closed| *closed).await;
    }

    #[cfg(test)]
    pub(crate) fn reserved_total(&self) -> usize {
        self.lock().reserved_total
    }

    #[cfg(test)]
    pub(crate) fn reserved_ordinary(&self) -> usize {
        self.lock().reserved_ordinary
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::{CallBudget, CallContext, CallOrigin};
    use serde_json::Value;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::sync::oneshot;

    fn execution(id: &str) -> (Execution, oneshot::Receiver<super::super::Outcome>) {
        let (completion, receiver) = tokio::sync::oneshot::channel();
        let budget = Arc::new(CallBudget::new(Duration::from_secs(10)));
        let context = CallContext::new(id, CallOrigin::ExtensionCall, budget);
        (
            Execution {
                method: "command".into(),
                args: Value::Null,
                completion,
                queued_at: std::time::Instant::now(),
                context,
                operation_id: None,
            },
            receiver,
        )
    }

    #[tokio::test]
    async fn calls_run_in_strict_fifo_order() {
        let queue = ExecutionQueue::new(8);
        let mut receivers = Vec::new();
        for id in ["first", "second", "third", "fourth", "fifth"] {
            let (item, receiver) = execution(id);
            queue.try_push(item).ok().unwrap();
            receivers.push(receiver);
        }
        let mut order = Vec::new();
        while let Some(item) = queue.recv().await {
            order.push(item.context.request_id);
            if order.len() == 5 {
                break;
            }
        }
        assert_eq!(order, ["first", "second", "third", "fourth", "fifth"]);
        drop(receivers);
    }

    #[tokio::test]
    async fn overload_releases_dropped_callers_and_recovers_after_dequeue() {
        let queue = ExecutionQueue::new(2);
        let (a, ra) = execution("a");
        let (b, _rb) = execution("b");
        let (c, rc) = execution("c");
        queue.try_push(a).ok().unwrap();
        queue.try_push(b).ok().unwrap();
        assert!(matches!(queue.try_push(c), Err(QueuePushError::Full)));
        drop(ra);
        let (d, _rd) = execution("d");
        queue.try_push(d).ok().unwrap();
        assert_eq!(queue.len(), 2);
        assert_eq!(queue.recv().await.unwrap().context.request_id, "b");
        assert_eq!(queue.recv().await.unwrap().context.request_id, "d");
        drop(rc);
        let (e, _re) = execution("e");
        queue.try_push(e).ok().unwrap();
        assert_eq!(queue.recv().await.unwrap().context.request_id, "e");
        queue.close();
        assert!(queue.recv().await.is_none());
        assert!(matches!(
            queue.try_push(execution("late").0),
            Err(QueuePushError::Closed)
        ));
    }

    #[tokio::test]
    async fn page_queue_reserves_control_slots_per_page_and_plugin() {
        let queue = Arc::new(PageQueue::new());
        let mut receivers = Vec::new();
        for index in 0..PAGE_ORDINARY_PER_PAGE {
            let (item, receiver) = execution(&format!("ordinary-{index}"));
            queue
                .try_push(item, "page-a".into(), PageJobKind::Ordinary)
                .ok()
                .unwrap();
            receivers.push(receiver);
        }
        let (overflow, _) = execution("ordinary-overflow");
        assert!(matches!(
            queue.try_push(overflow, "page-a".into(), PageJobKind::Ordinary),
            Err(QueuePushError::Full)
        ));
        for index in 0..2 {
            let (item, receiver) = execution(&format!("control-{index}"));
            queue
                .try_push(item, "page-a".into(), PageJobKind::Control)
                .ok()
                .unwrap();
            receivers.push(receiver);
        }
        let (extra_control, _) = execution("extra-control");
        assert!(matches!(
            queue.try_push(extra_control, "page-a".into(), PageJobKind::Control),
            Err(QueuePushError::Full)
        ));
        assert_eq!(queue.reserved_total(), PAGE_CAPACITY);
        assert_eq!(queue.reserved_ordinary(), PAGE_ORDINARY_PER_PAGE);
        // Releasing one queued ordinary slot makes room again without waiting
        // for the busy page.
        receivers.remove(0);
        let (restored, restored_rx) = execution("ordinary-restored");
        queue
            .try_push(restored, "page-a".into(), PageJobKind::Ordinary)
            .ok()
            .unwrap();
        receivers.push(restored_rx);
        assert_eq!(queue.reserved_ordinary(), PAGE_ORDINARY_PER_PAGE);

        // Plugin-wide ordinary limit: 24 ordinary jobs across pages.
        let mut plugin_receivers = Vec::new();
        let mut pushed_ordinary = PAGE_ORDINARY_PER_PAGE;
        'outer: for page in ["p1", "p2", "p3", "p4", "p5"] {
            for index in 0..PAGE_ORDINARY_PER_PAGE {
                if pushed_ordinary >= PAGE_ORDINARY_LIMIT {
                    break 'outer;
                }
                let (item, receiver) = execution(&format!("{page}-{index}"));
                if queue
                    .try_push(item, page.into(), PageJobKind::Ordinary)
                    .is_ok()
                {
                    pushed_ordinary += 1;
                    plugin_receivers.push(receiver);
                } else {
                    break;
                }
            }
        }
        assert_eq!(pushed_ordinary, PAGE_ORDINARY_LIMIT);
        let (plugin_overflow, _) = execution("plugin-overflow");
        assert!(matches!(
            queue.try_push(plugin_overflow, "fresh-page".into(), PageJobKind::Ordinary),
            Err(QueuePushError::Full)
        ));
        let mut controls = 0;
        'controls: for page in ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"] {
            for _ in 0..2 {
                if controls >= 8 {
                    break 'controls;
                }
                let (item, receiver) = execution(&format!("control-{page}-{controls}"));
                match queue.try_push(item, page.into(), PageJobKind::Control) {
                    Ok(()) => {
                        controls += 1;
                        plugin_receivers.push(receiver);
                    }
                    Err(QueuePushError::Full | QueuePushError::Closed) => break,
                }
            }
        }
        assert_eq!(controls, PAGE_QUEUE_CAPACITY - PAGE_ORDINARY_LIMIT - 2);
        let (plugin_control_overflow, _) = execution("plugin-control-overflow");
        assert!(matches!(
            queue.try_push(
                plugin_control_overflow,
                "fresh-control".into(),
                PageJobKind::Control
            ),
            Err(QueuePushError::Full)
        ));
        // Dropping a queued ordinary caller releases both page and plugin
        // capacity.
        plugin_receivers.remove(0);
        let (recovered, _recovered_rx) = execution("recovered");
        queue
            .try_push(recovered, "p1".into(), PageJobKind::Ordinary)
            .ok()
            .unwrap();
        drop(receivers);
        drop(plugin_receivers);
    }

    #[tokio::test]
    async fn page_queue_round_robins_pages_and_bounds_control_burst() {
        let queue = Arc::new(PageQueue::new());
        let mut receivers = Vec::new();
        for round in 0..2 {
            for page in ["a", "b", "c"] {
                let (item, receiver) = execution(&format!("{page}-{round}"));
                queue
                    .try_push(item, page.to_string(), PageJobKind::Ordinary)
                    .ok()
                    .unwrap();
                receivers.push(receiver);
            }
        }
        // Queue via direct push bypasses try_push quota accounting only by using
        // separate receivers above; this test inspects pure pop order.
        let mut order = Vec::new();
        for _ in 0..6 {
            let (item, permit) = queue.recv().await.unwrap();
            order.push(item.context.request_id);
            drop(permit);
        }
        assert_eq!(order, ["a-0", "b-0", "c-0", "a-1", "b-1", "c-1"]);

        let mut receivers = Vec::new();
        let mut pushed = 0;
        'pages: for page in ["a", "b", "c", "d"] {
            for index in 0..4 {
                let (item, receiver) = execution(&format!("control-{page}-{index}"));
                if queue
                    .try_push(item, page.to_string(), PageJobKind::Control)
                    .is_ok()
                {
                    pushed += 1;
                    receivers.push(receiver);
                } else {
                    break 'pages;
                }
            }
        }
        assert_eq!(pushed, 16);
        let (ordinary, ordinary_rx) = execution("ordinary-target");
        queue
            .try_push(ordinary, "e".into(), PageJobKind::Ordinary)
            .ok()
            .unwrap();
        receivers.push(ordinary_rx);
        let mut seen = Vec::new();
        for index in 0..12 {
            let (item, permit) = queue.recv().await.unwrap();
            seen.push((index, item.context.request_id));
            drop(permit);
        }
        let ordinary_position = seen
            .iter()
            .find(|(_, id)| id == "ordinary-target")
            .map(|(index, _)| *index)
            .expect("ordinary job scheduled");
        assert!(
            ordinary_position <= PAGE_CONTROL_BURST,
            "ordinary progress after control burst: {seen:?}"
        );
        drop(receivers);
    }

    #[tokio::test]
    async fn close_is_visible_to_late_subscribers_without_waiters() {
        let queue = ExecutionQueue::new(4);
        // Close before any receiver subscribes: the close signal must still be
        // retained for a later worker exit check.
        queue.close();
        tokio::time::timeout(Duration::from_millis(100), queue.closed())
            .await
            .expect("late closed() waiter must not hang");
        assert!(queue.recv().await.is_none());
        assert!(queue.is_closed());
    }
}
