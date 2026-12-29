use serde::Serialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use tauri::{Manager, WebviewWindow};

#[cfg(desktop)]
use crate::floating_lyrics::PLUGIN_WINDOW_LABEL_PREFIX;
#[cfg(desktop)]
use crate::interface::plugin_window::with_registered_window;

pub(crate) const DRAWING_BUDGET_PHONE: u64 = 32 * 1024 * 1024;
pub(crate) const DRAWING_BUDGET_DESKTOP: u64 = 64 * 1024 * 1024;

pub(crate) const DRAWING_BUDGET_LIMIT: u64 = if cfg!(desktop) {
    DRAWING_BUDGET_DESKTOP
} else {
    DRAWING_BUDGET_PHONE
};

const MAX_SESSION_BYTES: usize = 128;
const MAX_RETIRED_SESSIONS: usize = 1024;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[cfg_attr(all(test, desktop), derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct DrawingBudgetReply {
    pub sequence: u64,
    pub granted_bytes: u64,
    pub limit_bytes: u64,
    pub total_bytes: u64,
    pub peak_bytes: u64,
    pub applied: bool,
    pub stale: bool,
    pub revoked: bool,
}

#[derive(Clone, Debug)]
struct WindowLease {
    session: String,
    sequence: u64,
    bytes: u64,
    requested_bytes: u64,
}

pub(crate) struct DrawingBudget {
    limit_bytes: u64,
    total_bytes: u64,
    peak_bytes: u64,
    documents: BTreeMap<String, String>,
    generations: BTreeMap<String, u64>,
    windows: BTreeMap<String, WindowLease>,
    retired_sessions: HashSet<String>,
    retired_order: VecDeque<String>,
}

impl DrawingBudget {
    pub(crate) fn new(limit_bytes: u64) -> Self {
        Self {
            limit_bytes,
            total_bytes: 0,
            peak_bytes: 0,
            documents: BTreeMap::new(),
            generations: BTreeMap::new(),
            windows: BTreeMap::new(),
            retired_sessions: HashSet::new(),
            retired_order: VecDeque::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn limit_bytes(&self) -> u64 {
        self.limit_bytes
    }

    #[cfg(test)]
    pub(crate) fn total_bytes(&self) -> u64 {
        self.total_bytes
    }

    #[cfg(test)]
    pub(crate) fn peak_bytes(&self) -> u64 {
        self.peak_bytes
    }

    #[cfg(test)]
    pub(crate) fn window_bytes(&self, label: &str) -> u64 {
        self.windows.get(label).map_or(0, |entry| entry.bytes)
    }

    fn reply(
        &self,
        sequence: u64,
        granted_bytes: u64,
        applied: bool,
        stale: bool,
        revoked: bool,
    ) -> DrawingBudgetReply {
        DrawingBudgetReply {
            sequence,
            granted_bytes,
            limit_bytes: self.limit_bytes,
            total_bytes: self.total_bytes,
            peak_bytes: self.peak_bytes,
            applied,
            stale,
            revoked,
        }
    }

    fn retire_session(&mut self, session: &str) {
        if session.is_empty() || !self.retired_sessions.insert(session.to_owned()) {
            return;
        }
        self.retired_order.push_back(session.to_owned());
        while self.retired_order.len() > MAX_RETIRED_SESSIONS {
            if let Some(oldest) = self.retired_order.pop_front() {
                self.retired_sessions.remove(&oldest);
            }
        }
    }

    fn retire_window(&mut self, label: &str) -> u64 {
        let Some(entry) = self.windows.remove(label) else {
            return 0;
        };
        self.total_bytes = self.total_bytes.saturating_sub(entry.bytes);
        self.retire_session(&entry.session);
        entry.bytes
    }

    pub(crate) fn release_window(&mut self, label: &str) -> u64 {
        if label.is_empty() {
            return 0;
        }
        self.documents.remove(label);
        self.retire_window(label)
    }

    #[cfg(target_os = "macos")]
    fn take_failed_main(&mut self) -> bool {
        let attached = self.documents.contains_key("main");
        self.release_window("main");
        attached
    }

    pub(crate) fn release_all_windows(&mut self) {
        self.documents.clear();
        self.generations.clear();
        let labels: Vec<String> = self.windows.keys().cloned().collect();
        for label in labels {
            self.retire_window(&label);
        }
    }

    #[cfg(desktop)]
    fn attach(&mut self, label: &str, generation: u64) {
        self.release_window(label);
        self.generations.insert(label.to_owned(), generation);
    }

    #[cfg(desktop)]
    fn detach(&mut self, label: &str, generation: u64) {
        if self.generations.get(label) == Some(&generation) {
            self.generations.remove(label);
            self.release_window(label);
        }
    }

    // Issued by a native load callback, never by the first IPC to arrive.
    fn document_event(
        &mut self,
        label: &str,
        owner: Option<u64>,
        finished: bool,
    ) -> Option<String> {
        if self.generations.get(label).copied() != owner {
            return None;
        }
        if !finished {
            self.release_window(label);
            return None;
        }
        let session = self.documents.entry(label.into()).or_insert_with(|| {
            let nonce = uuid::Uuid::new_v4();
            owner.map_or_else(|| nonce.to_string(), |id| format!("{id}:{nonce}"))
        });
        Some(session.clone())
    }

    fn document_lease(
        &mut self,
        label: &str,
        session: &str,
        sequence: u64,
        bytes: u64,
    ) -> DrawingBudgetReply {
        if self.documents.get(label).map(String::as_str) != Some(session) {
            return self.reply(0, 0, false, false, true);
        }
        self.lease(label, session, sequence, bytes)
    }

    pub(crate) fn lease(
        &mut self,
        label: &str,
        session: &str,
        sequence: u64,
        bytes: u64,
    ) -> DrawingBudgetReply {
        if label.is_empty() || session.is_empty() {
            return self.reply(0, 0, false, false, true);
        }
        if let Some(generation) = self.generations.get(label) {
            if !session
                .split_once(':')
                .is_some_and(|(id, _)| id.parse::<u64>().ok() == Some(*generation))
            {
                return self.reply(0, 0, false, false, true);
            }
        } else if session.contains(':') {
            return self.reply(0, 0, false, false, true);
        }
        if self.retired_sessions.contains(session) {
            return self.reply(0, 0, false, false, true);
        }
        if self
            .windows
            .get(label)
            .is_some_and(|entry| entry.session != session)
        {
            self.retire_window(label);
        }
        let existing = self.windows.get(label).cloned();
        if let Some(entry) = &existing {
            if sequence < entry.sequence {
                return self.reply(entry.sequence, entry.bytes, false, true, false);
            }
            if sequence == entry.sequence {
                if bytes == entry.requested_bytes {
                    let applied = entry.bytes == bytes;
                    return self.reply(entry.sequence, entry.bytes, applied, false, false);
                }
                return self.reply(entry.sequence, entry.bytes, false, true, false);
            }
        }
        let previous = existing.as_ref().map_or(0, |entry| entry.bytes);
        let other_total = self.total_bytes.saturating_sub(previous);
        let (next_bytes, applied) = if bytes == 0 {
            (0, true)
        } else if bytes <= self.limit_bytes && bytes <= self.limit_bytes.saturating_sub(other_total)
        {
            (bytes, true)
        } else {
            (previous, false)
        };
        self.total_bytes = other_total + next_bytes;
        if self.total_bytes > self.peak_bytes {
            self.peak_bytes = self.total_bytes;
        }
        self.windows.insert(
            label.to_owned(),
            WindowLease {
                session: session.to_owned(),
                sequence,
                bytes: next_bytes,
                requested_bytes: bytes,
            },
        );
        self.reply(sequence, next_bytes, applied, false, false)
    }
}

static DRAWING_BUDGET: LazyLock<Mutex<DrawingBudget>> =
    LazyLock::new(|| Mutex::new(DrawingBudget::new(DRAWING_BUDGET_LIMIT)));
static WINDOW_CLEANUP_EPOCH: AtomicU64 = AtomicU64::new(0);

fn budget_guard() -> MutexGuard<'static, DrawingBudget> {
    DRAWING_BUDGET
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(target_os = "macos")]
pub(crate) fn generation(label: &str) -> Option<u64> {
    budget_guard().generations.get(label).copied()
}

#[cfg(desktop)]
pub(crate) fn document_matches(label: &str, document: &str) -> bool {
    budget_guard()
        .documents
        .get(label)
        .is_some_and(|id| id == document)
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn drawing_document_closed(window: WebviewWindow, session: String) {
    let mut budget = budget_guard();
    if budget.documents.get(window.label()) == Some(&session) {
        budget.release_window(window.label());
    }
}

pub(crate) fn page_event(
    view: &tauri::Webview,
    owner: Option<u64>,
    event: tauri::webview::PageLoadEvent,
) {
    let label = view.label();
    let session = budget_guard().document_event(
        label,
        owner,
        matches!(event, tauri::webview::PageLoadEvent::Finished),
    );
    if let Some(id) = session {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if label == "main" {
            #[cfg(target_os = "macos")]
            RETRY_ON_RECALL.store(false, Ordering::Release);
            static FIRST: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            if FIRST.get_or_init(|| id.clone()) == &id {
                let _ = view.eval(format!("window.__BM_FIRST_DOCUMENT__='{id}'"));
            }
        }
        // IDs contain only the native generation and a UUID.
        let _ = view.eval(include_str!("drawing_document.js").replace("__BM_SESSION_ID__", &id));
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(crate) fn terminated(view: &tauri::Webview) {
    #[cfg(target_os = "macos")]
    if view.label() == "main" && crate::desktop_output::installed(view.app_handle()) {
        WINDOW_CLEANUP_EPOCH.fetch_add(1, Ordering::AcqRel);
        let reload = budget_guard().take_failed_main();
        if reload && let Some(host) = view.try_state::<crate::interface::mcp_host::McpHost>() {
            host.cancel_prompts();
        }
        // A second termination before Finished must not start a parallel
        // reload. Leave one retry for an explicit recall instead.
        if !reload || view.reload().is_err() {
            RETRY_ON_RECALL.store(true, Ordering::Release);
        }
        return;
    }
    release_window(view.label());
    #[cfg(target_os = "ios")]
    if view.label() == "main" {
        crate::ios_playback::retire_document();
        // Re-enter the ordinary listener + snapshot bootstrap, never issue play.
        let _ = view.reload();
    }
}

// Only the main view mounts the standard-page host and owns resource handles.
// A presentation view gets no decoded/page pool of its own. Its drawing requests
// share the existing application pool and carry a native window incarnation.
#[cfg(desktop)]
pub(crate) fn build_auxiliary(
    builder: tauri::WebviewWindowBuilder<'_, tauri::Wry, tauri::AppHandle>,
) -> tauri::Result<WebviewWindow> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let generation = NEXT.fetch_add(1, Ordering::Relaxed);
    let window = builder
        .on_page_load(move |w, p| page_event(w.as_ref(), Some(generation), p.event()))
        .initialization_script(format!(
            "Object.defineProperty(window,'__BM_VIEW_GENERATION__',{{value:'{generation}'}})"
        ))
        .build()?;
    let label = window.label().to_owned();
    budget_guard().attach(&label, generation);
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            budget_guard().detach(&label, generation);
        }
    });
    Ok(window)
}

pub(crate) fn release_window(label: &str) {
    if label.is_empty() {
        return;
    }
    // Commands retry when this changes while checking the live window, so a
    // concurrent Destroyed event cannot miss a lease created just before it.
    WINDOW_CLEANUP_EPOCH.fetch_add(1, Ordering::AcqRel);
    budget_guard().release_window(label);
}

pub(crate) fn release_all_windows() {
    WINDOW_CLEANUP_EPOCH.fetch_add(1, Ordering::AcqRel);
    budget_guard().release_all_windows();
}

fn validate_request(session: &str, sequence: u64) -> Result<(), String> {
    if session.trim().is_empty()
        || session.len() > MAX_SESSION_BYTES
        || session.chars().any(char::is_control)
    {
        return Err("绘制预算会话无效".into());
    }
    if sequence == 0 {
        return Err("绘制预算序列无效".into());
    }
    Ok(())
}

#[cfg(desktop)]
fn lease_plugin_window(
    app: &tauri::AppHandle,
    label: &str,
    session: &str,
    sequence: u64,
    bytes: u64,
) -> Result<DrawingBudgetReply, String> {
    for _ in 0..3 {
        let epoch = WINDOW_CLEANUP_EPOCH.load(Ordering::Acquire);
        if app.get_webview_window(label).is_none() {
            return Err("窗口已关闭".into());
        }
        let leased = with_registered_window(app, label, || {
            let mut budget = budget_guard();
            if WINDOW_CLEANUP_EPOCH.load(Ordering::Acquire) != epoch {
                return None;
            }
            Some(budget.document_lease(label, session, sequence, bytes))
        });
        match leased {
            None => return Err("窗口已关闭".into()),
            Some(Some(reply)) => return Ok(reply),
            Some(None) => continue,
        }
    }
    Err("窗口状态已变化".into())
}

#[tauri::command]
#[cfg_attr(all(test, desktop), specta::specta)]
pub fn drawing_budget_lease(
    window: WebviewWindow,
    session: String,
    sequence: u64,
    bytes: u64,
) -> Result<DrawingBudgetReply, String> {
    validate_request(&session, sequence)?;
    let label = window.label().to_owned();
    let app = window.app_handle();
    #[cfg(desktop)]
    if label.starts_with(PLUGIN_WINDOW_LABEL_PREFIX) {
        return lease_plugin_window(app, &label, &session, sequence, bytes);
    }
    for _ in 0..3 {
        let epoch = WINDOW_CLEANUP_EPOCH.load(Ordering::Acquire);
        if app.get_webview_window(&label).is_none() {
            return Err("窗口已关闭".into());
        }
        let mut budget = budget_guard();
        if WINDOW_CLEANUP_EPOCH.load(Ordering::Acquire) != epoch {
            continue;
        }
        return Ok(budget.document_lease(&label, &session, sequence, bytes));
    }
    Err("窗口状态已变化".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    fn lease(
        budget: &mut DrawingBudget,
        window: &str,
        session: &str,
        sequence: u64,
        bytes: u64,
    ) -> DrawingBudgetReply {
        budget.lease(window, session, sequence, bytes)
    }

    #[test]
    fn phone_budget_shares_32_mib_across_windows_and_reclaims() {
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_PHONE);
        let main = lease(&mut budget, "main", "main-page", 1, 20 * MIB);
        assert!(main.applied);
        assert_eq!(main.granted_bytes, 20 * MIB);
        assert_eq!(main.limit_bytes, 32 * MIB);
        assert_eq!(budget.total_bytes(), 20 * MIB);

        let child = lease(&mut budget, "plugin-page-a", "child-page", 1, 13 * MIB);
        assert!(!child.applied);
        assert_eq!(child.granted_bytes, 0);
        assert_eq!(child.total_bytes, 20 * MIB);
        assert_eq!(child.peak_bytes, 20 * MIB);

        let shrunk = lease(&mut budget, "main", "main-page", 2, 16 * MIB);
        assert!(shrunk.applied);
        assert_eq!(budget.total_bytes(), 16 * MIB);

        let child = lease(&mut budget, "plugin-page-a", "child-page", 2, 12 * MIB);
        assert!(child.applied);
        assert_eq!(child.granted_bytes, 12 * MIB);
        assert_eq!(budget.total_bytes(), 28 * MIB);
        assert_eq!(budget.peak_bytes(), 28 * MIB);

        let released = lease(&mut budget, "plugin-page-a", "child-page", 3, 0);
        assert!(released.applied);
        assert_eq!(released.granted_bytes, 0);
        assert_eq!(budget.total_bytes(), 16 * MIB);
        assert_eq!(budget.peak_bytes(), 28 * MIB);
    }

    #[test]
    fn desktop_budget_lets_one_window_hold_the_64_mib_limit_and_degrades_others() {
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        let first = lease(&mut budget, "main", "main-page", 1, 48 * MIB);
        assert!(first.applied);
        assert_eq!(first.granted_bytes, 48 * MIB);
        assert_eq!(first.limit_bytes, 64 * MIB);

        let second = lease(&mut budget, "window-b", "page-b", 1, 32 * MIB);
        assert!(!second.applied);
        assert_eq!(second.granted_bytes, 0);
        assert_eq!(second.total_bytes, 48 * MIB);

        assert!(lease(&mut budget, "main", "main-page", 2, 32 * MIB).applied);
        let second = lease(&mut budget, "window-b", "page-b", 2, 32 * MIB);
        assert!(second.applied);
        assert_eq!(second.granted_bytes, 32 * MIB);
        assert_eq!(second.total_bytes, 64 * MIB);
        assert_eq!(second.peak_bytes, 64 * MIB);

        let third = lease(&mut budget, "window-c", "page-c", 1, 1);
        assert!(!third.applied);
        assert_eq!(third.total_bytes, 64 * MIB);

        assert_eq!(budget.release_window("window-b"), 32 * MIB);
        assert_eq!(budget.release_window("window-b"), 0);
        assert_eq!(budget.total_bytes(), 32 * MIB);
        let third = lease(&mut budget, "window-c", "page-c", 2, 32 * MIB);
        assert!(third.applied);
        assert_eq!(third.total_bytes, 64 * MIB);

        budget.release_all_windows();
        assert_eq!(budget.total_bytes(), 0);
        assert_eq!(budget.peak_bytes(), 64 * MIB);
    }

    #[test]
    fn lease_is_idempotent_and_ignores_out_of_order_requests() {
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        let accepted = lease(&mut budget, "main", "session", 1, 10 * MIB);
        assert!(accepted.applied);
        let repeated = lease(&mut budget, "main", "session", 1, 10 * MIB);
        assert!(repeated.applied);
        assert!(!repeated.stale);
        assert_eq!(repeated.granted_bytes, 10 * MIB);
        assert_eq!(budget.total_bytes(), 10 * MIB);

        let conflict = lease(&mut budget, "main", "session", 1, 4 * MIB);
        assert!(!conflict.applied);
        assert!(conflict.stale);
        assert_eq!(conflict.granted_bytes, 10 * MIB);
        assert_eq!(budget.total_bytes(), 10 * MIB);

        let newer = lease(&mut budget, "main", "session", 3, 20 * MIB);
        assert!(newer.applied);
        let older = lease(&mut budget, "main", "session", 2, 4 * MIB);
        assert!(!older.applied);
        assert!(older.stale);
        assert_eq!(older.sequence, 3);
        assert_eq!(older.granted_bytes, 20 * MIB);
        assert_eq!(budget.total_bytes(), 20 * MIB);

        assert!(lease(&mut budget, "main", "session", 4, 0).applied);
        assert_eq!(budget.total_bytes(), 0);
        let late = lease(&mut budget, "main", "session", 3, 20 * MIB);
        assert!(!late.applied);
        assert!(late.stale);
        assert_eq!(late.granted_bytes, 0);
        assert_eq!(budget.total_bytes(), 0);

        let resumed = lease(&mut budget, "main", "session", 5, 5 * MIB);
        assert!(resumed.applied);
        assert_eq!(budget.total_bytes(), 5 * MIB);
    }

    #[test]
    fn oversized_requests_advance_the_watermark_and_reject_older_requests() {
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_PHONE);
        let oversized = lease(&mut budget, "main", "session", 2, 33 * MIB);
        assert!(!oversized.applied);
        assert_eq!(oversized.sequence, 2);
        assert_eq!(budget.total_bytes(), 0);
        let repeated = lease(&mut budget, "main", "session", 2, 33 * MIB);
        assert!(!repeated.applied);
        assert!(!repeated.stale);
        assert_eq!(repeated.granted_bytes, 0);
        let conflict = lease(&mut budget, "main", "session", 2, 0);
        assert!(!conflict.applied);
        assert!(conflict.stale);
        assert_eq!(budget.total_bytes(), 0);

        let older = lease(&mut budget, "main", "session", 1, 8 * MIB);
        assert!(!older.applied);
        assert!(older.stale);
        assert_eq!(budget.total_bytes(), 0);

        let smaller = lease(&mut budget, "main", "session", 3, 8 * MIB);
        assert!(smaller.applied);
        assert_eq!(budget.total_bytes(), 8 * MIB);
    }

    #[test]
    fn replacement_and_destroyed_windows_revoke_late_sessions() {
        let mut budget = DrawingBudget::new(DRAWING_BUDGET_DESKTOP);
        assert!(lease(&mut budget, "window-a", "old-session", 1, 12 * MIB).applied);

        let replacement = lease(&mut budget, "window-a", "new-session", 1, 8 * MIB);
        assert!(replacement.applied);
        assert_eq!(budget.total_bytes(), 8 * MIB);
        assert_eq!(budget.window_bytes("window-a"), 8 * MIB);
        let late = lease(&mut budget, "window-a", "old-session", 2, 4 * MIB);
        assert!(late.revoked);
        assert_eq!(late.granted_bytes, 0);
        assert_eq!(budget.total_bytes(), 8 * MIB);

        assert_eq!(budget.release_window("window-a"), 8 * MIB);
        assert_eq!(budget.release_window("window-a"), 0);
        assert_eq!(budget.total_bytes(), 0);
        let after_destroy = lease(&mut budget, "window-a", "new-session", 2, 4 * MIB);
        assert!(after_destroy.revoked);
        assert_eq!(after_destroy.granted_bytes, 0);
        assert_eq!(budget.total_bytes(), 0);

        let reopened = lease(&mut budget, "window-a", "reopened-session", 1, 4 * MIB);
        assert!(reopened.applied);
        assert_eq!(reopened.granted_bytes, 4 * MIB);
        assert_eq!(budget.total_bytes(), 4 * MIB);
    }

    #[cfg(desktop)]
    #[test]
    fn stale_window_cannot_charge_or_release_replacement() {
        let mut b = DrawingBudget::new(64 * MIB);
        b.attach("lyrics", 1);
        assert!(b.lease("lyrics", "1:first", 1, 100).applied);
        b.attach("lyrics", 2);
        assert!(b.lease("lyrics", "2:next", 1, 200).applied);
        b.detach("lyrics", 1);
        assert!(b.lease("lyrics", "1:unseen", 1, 0).revoked);
        assert!(b.lease("lyrics", "stale", 2, 0).revoked);
        assert_eq!(b.total_bytes(), 200);
        b.detach("lyrics", 2);
        assert_eq!(b.total_bytes(), 0);
        assert!(b.lease("lyrics", "2:late", 3, 200).revoked);
    }

    #[test]
    fn reload_reclaims_without_new_request_and_rejects_unseen_old_documents() {
        for label in ["main", "floating-lyrics", "plugin-lyrics-test"] {
            let mut b = DrawingBudget::new(64 * MIB);
            let owner = if label == "main" {
                None
            } else {
                b.generations.insert(label.into(), 7);
                Some(7)
            };
            let first = b.document_event(label, owner, true).unwrap();
            assert!(b.document_lease(label, &first, 1, 4 * MIB).applied);
            b.document_event(label, owner, false);
            assert_eq!(b.total_bytes(), 0);
            let delayed = b.document_event(label, owner, true).unwrap();
            b.document_event(label, owner, false);
            let now = b.document_event(label, owner, true).unwrap();
            assert!(b.document_lease(label, &now, 1, 4 * MIB).applied);
            for old in [first, delayed] {
                assert!(b.document_lease(label, &old, 1, 2 * MIB).revoked);
                assert!(b.document_lease(label, &old, 9, 0).revoked);
            }
            b.document_event(label, Some(3), false);
            assert_eq!(b.total_bytes(), 4 * MIB);
            assert!(b.document_lease(label, &now, 2, 5 * MIB).applied);
            b.release_window(label);
            assert!(b.document_lease(label, &now, 3, MIB).revoked);
            assert_eq!(b.total_bytes(), 0);
        }
    }

    #[test]
    fn invalid_requests_are_rejected() {
        assert!(validate_request("", 1).is_err());
        assert!(validate_request("   ", 1).is_err());
        assert!(validate_request(&"x".repeat(MAX_SESSION_BYTES + 1), 1).is_err());
        assert!(validate_request("bad\nsession", 1).is_err());
        assert!(validate_request("session", 0).is_err());
        assert!(validate_request("session", 1).is_ok());
    }

    #[test]
    fn global_release_window_and_exit_fallback_clear_leases() {
        let first = budget_guard().lease("global-window-a", "global-session-a", 1, 6 * MIB);
        let second = budget_guard().lease("global-window-b", "global-session-b", 1, 5 * MIB);
        assert!(first.applied);
        assert!(second.applied);
        let before = budget_guard().total_bytes();
        assert!(before >= 11 * MIB);

        release_window("global-window-a");
        assert_eq!(budget_guard().window_bytes("global-window-a"), 0);
        let late = budget_guard().lease("global-window-a", "global-session-a", 2, MIB);
        assert!(late.revoked);
        assert_eq!(budget_guard().window_bytes("global-window-b"), 5 * MIB);

        release_all_windows();
        assert_eq!(budget_guard().total_bytes(), 0);
    }

    #[test]
    fn limits_cover_requested_platform_values() {
        assert_eq!(DRAWING_BUDGET_PHONE, 32 * MIB);
        assert_eq!(DRAWING_BUDGET_DESKTOP, 64 * MIB);
        assert_eq!(
            DrawingBudget::new(DRAWING_BUDGET_PHONE).limit_bytes(),
            32 * MIB
        );
        assert_eq!(
            DrawingBudget::new(DRAWING_BUDGET_DESKTOP).limit_bytes(),
            64 * MIB
        );
    }
}

#[cfg(target_os = "macos")]
static RETRY_ON_RECALL: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub(crate) fn retry_on_recall(view: &tauri::WebviewWindow) {
    let missing = !budget_guard().documents.contains_key("main");
    if RETRY_ON_RECALL.swap(false, Ordering::AcqRel) && missing && view.reload().is_err() {
        RETRY_ON_RECALL.store(true, Ordering::Release);
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn one_reconnection_per_failed_main_and_no_old_lease() {
    let mut b = DrawingBudget::new(1024);
    let old = b.document_event("main", None, true).unwrap();
    assert!(b.take_failed_main());
    assert!(!b.take_failed_main());
    let next = b.document_event("main", None, true).unwrap();
    assert_ne!(next, old);
    assert!(!b.document_lease("main", &old, 1, 512).applied);
    assert!(b.document_lease("main", &next, 1, 512).applied);
    assert!(b.take_failed_main());
    assert_eq!(b.total_bytes(), 0);
}
