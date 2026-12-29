//! Host-side validation and rate limiting for worker log batches.
//!
//! The worker already limits console output, but plugin code runs inside the
//! worker process. This independent gate rejects malformed batches and drops
//! entries that exceed the host window without touching the 8 MiB business
//! frame budget.

use super::{PluginFailure, logging_generated, protocol::LogEntry};
use std::time::{Duration, Instant};

pub(super) struct HostLogGate {
    enabled: bool,
    sink: Option<super::DebugSink>,
    window_start: Instant,
    used: usize,
    dropped: u64,
}

impl HostLogGate {
    pub(super) fn new(enabled: bool) -> Self {
        Self {
            enabled,
            sink: None,
            window_start: Instant::now(),
            used: 0,
            dropped: 0,
        }
    }

    pub(super) fn with_sink(mut self, sink: Option<super::DebugSink>) -> Self {
        self.sink = sink;
        self
    }

    /// Accept a validated batch and return the cumulative dropped count.
    pub(super) fn accept(
        &mut self,
        entries: &[LogEntry],
        worker_dropped: u64,
        now: Instant,
    ) -> Result<u64, PluginFailure> {
        if !self.enabled {
            return Err(PluginFailure::protocol());
        }
        if entries.len() > logging_generated::MAX_BATCH_ENTRIES {
            return Err(PluginFailure::protocol());
        }
        let batch_bytes = entries.iter().try_fold(0usize, |total, entry| {
            if entry.args.len() > logging_generated::MAX_ARGS {
                return None;
            }
            let bytes = entry
                .args
                .iter()
                .try_fold(0usize, |total, arg| total.checked_add(arg.len()))?;
            if bytes > logging_generated::MAX_ENTRY_BYTES {
                return None;
            }
            total.checked_add(bytes)
        });
        if !matches!(batch_bytes, Some(bytes) if bytes <= logging_generated::MAX_BATCH_BYTES) {
            return Err(PluginFailure::protocol());
        }
        if now.saturating_duration_since(self.window_start)
            >= Duration::from_millis(logging_generated::RATE_WINDOW_MS as u64)
        {
            self.window_start = now;
            self.used = 0;
        }
        let remaining = logging_generated::MAX_HOST_ENTRIES_PER_WINDOW.saturating_sub(self.used);
        let accepted = entries.len().min(remaining);
        self.used += accepted;
        let rejected = (entries.len() - accepted) as u64;
        self.dropped = self
            .dropped
            .saturating_add(rejected)
            .saturating_add(worker_dropped);
        if let Some(sink) = &self.sink {
            for entry in entries.iter().take(accepted) {
                sink(serde_json::json!({"kind":"console","entry":entry,"dropped":self.dropped}));
            }
        }
        Ok(self.dropped)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_runtime::protocol::LogLevel;

    fn entry(text: &str) -> LogEntry {
        LogEntry {
            level: LogLevel::Info,
            at: 1,
            args: vec![text.to_owned()],
        }
    }

    #[test]
    fn disabled_gate_rejects_log_batches() {
        let mut gate = HostLogGate::new(false);
        let error = gate.accept(&[entry("x")], 0, Instant::now()).unwrap_err();
        assert_eq!(error.code, "internal");
    }

    #[test]
    fn malformed_batches_are_rejected_before_rate_accounting() {
        let now = Instant::now();
        let mut gate = HostLogGate::new(true);
        let too_many = vec![entry("x"); logging_generated::MAX_BATCH_ENTRIES + 1];
        assert!(gate.accept(&too_many, 0, now).is_err());

        let too_many_args = LogEntry {
            level: LogLevel::Info,
            at: 1,
            args: vec!["x".into(); logging_generated::MAX_ARGS + 1],
        };
        assert!(gate.accept(&[too_many_args], 0, now).is_err());

        let oversized = LogEntry {
            level: LogLevel::Info,
            at: 1,
            args: vec!["x".repeat(logging_generated::MAX_ENTRY_BYTES + 1)],
        };
        assert!(gate.accept(&[oversized], 0, now).is_err());

        let entry_at_limit = LogEntry {
            level: LogLevel::Info,
            at: 1,
            args: vec!["x".repeat(logging_generated::MAX_ENTRY_BYTES)],
        };
        let oversized_batch = vec![entry_at_limit; logging_generated::MAX_BATCH_ENTRIES];
        assert!(gate.accept(&oversized_batch, 0, now).is_err());
        assert_eq!(gate.used, 0);
    }

    #[test]
    fn host_window_drops_excess_entries_and_recovers_after_reset() {
        let mut gate = HostLogGate::new(true);
        let start = gate.window_start;
        let batch = vec![entry("x"); logging_generated::MAX_BATCH_ENTRIES];
        let count = logging_generated::MAX_BATCH_ENTRIES;
        let full_batches = logging_generated::MAX_HOST_ENTRIES_PER_WINDOW / count;
        let mut dropped = 0;
        for index in 0..full_batches {
            dropped = gate
                .accept(&batch, 0, start + Duration::from_millis(index as u64))
                .unwrap();
        }
        assert_eq!(dropped, 0);
        let overflow = vec![entry("y"); logging_generated::MAX_BATCH_ENTRIES];
        dropped = gate
            .accept(&overflow, 2, start + Duration::from_millis(10))
            .unwrap();
        let rejected = overflow.len()
            - (logging_generated::MAX_HOST_ENTRIES_PER_WINDOW - full_batches * count);
        assert_eq!(dropped, 2 + rejected as u64);
        while gate.used < logging_generated::MAX_HOST_ENTRIES_PER_WINDOW {
            let remaining = logging_generated::MAX_HOST_ENTRIES_PER_WINDOW - gate.used;
            let step = remaining.min(logging_generated::MAX_BATCH_ENTRIES);
            dropped = gate
                .accept(
                    &vec![entry("z"); step],
                    0,
                    start + Duration::from_millis(20),
                )
                .unwrap();
        }
        assert_eq!(dropped, 2 + rejected as u64);
        dropped = gate
            .accept(
                &[entry("late")],
                0,
                start + Duration::from_millis(logging_generated::RATE_WINDOW_MS as u64),
            )
            .unwrap();
        assert_eq!(dropped, 2 + rejected as u64);
        assert_eq!(gate.used, 1);
    }
}
