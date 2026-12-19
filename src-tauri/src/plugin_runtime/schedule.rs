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
use std::sync::Mutex;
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
