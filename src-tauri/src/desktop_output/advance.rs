//! Only the service consumes an end edge. No JS callback is needed to advance.
use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
pub(super) struct Pending {
    live: Arc<AtomicBool>,
    pub warm: bool,
    natural: bool,
    target: Value,
    policy: Value,
    pub(super) retry: bool,
    authority: Option<crate::interface::queue_resolution::ResolutionFence>,
    pub direction: i32,
    result: tokio::sync::oneshot::Receiver<Result<Value, String>>,
    app: Option<AppHandle>,
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
        if let Some(app) = &self.app
            && let Ok(Ok(plan)) = self.result.try_recv()
            && let Some(url) = plan["url"].as_str()
        {
            app.state::<MediaProxy>().decide_playback(url, false);
        }
    }
}
impl Pending {
    fn valid(&self, queue: &queue::Queue) -> bool {
        self.policy == queue.resolution_policy()
            && queue.row(&self.target).is_some_and(|row| {
                queue::key(row) == queue::key(&self.target)
                    && ["id", "queueId", "bindingVersion", "source", "bounds"]
                        .iter()
                        .all(|k| row[*k] == self.target[*k])
            })
    }
}
impl Service {
    fn enqueue_step(&mut self, direction: i32, natural: bool, warm: bool) {
        if let Some(task) = &self.pending
            && !warm
            && !natural
            && !task.warm
            && !task.natural
            && direction == task.direction
            && direction != 0
        {
            self.queued_steps = self.queued_steps.saturating_add(direction);
        }
    }
    // Keep the resolver (including its cancellation token) for an unchanged
    // target. Dropping a speculative task must not consume a real advance.
    pub(super) fn refresh_intent(&mut self) -> Option<(i32, bool)> {
        let task = self.pending.as_ref()?;
        if !task.warm && task.valid(&self.queue) {
            return None;
        }
        self.warmed = false;
        let task = self.pending.take()?;
        if task.warm {
            return None;
        }
        if task.retry {
            self.finished = true;
            self.paused = true;
            return None;
        }
        Some((task.direction, task.natural))
    }
    pub(super) async fn advance(
        &mut self,
        app: &AppHandle,
        direction: i32,
        natural: bool,
        warm: bool,
    ) -> Result<(), String> {
        if !warm
            && self
                .pending
                .as_ref()
                .is_some_and(|task| !task.warm && task.direction != direction)
        {
            self.pending = None
        }
        self.enqueue_step(direction, natural, warm);
        if let Some(task) = self.pending.as_mut() {
            if warm || !task.warm {
                return Ok(());
            }
            if direction == task.direction && (natural || self.queue.header["repeatMode"] != "one")
            {
                task.warm = false;
                task.natural = natural;
                self.paused = false;
                self.update(app, &json!({"action":"pause"})).await?;
                return Ok(());
            }
        }
        self.pending = None;
        let mut proposal = self.queue.choose(&self.track, direction, natural);
        if proposal["input"].is_null() {
            if !warm && natural {
                self.paused = true;
                self.update(app, &json!({"action":"pause"})).await?;
            }
            return Ok(());
        }
        if !warm {
            self.paused = false;
            self.update(app, &json!({"action":"pause"})).await?;
        }

        if direction == 0 {
            proposal["input"]["refresh"] = json!(true);
            proposal["input"]["firstStart"] = json!(!self.confirmed);
            proposal["input"]["position"] = self.state["position"].clone();
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let live = Arc::new(AtomicBool::new(true));
        self.pending = Some(Pending {
            live: live.clone(),
            natural,
            retry: false,
            policy: self.queue.resolution_policy(),
            target: proposal["input"]["track"].clone(),
            authority: (proposal["input"]["track"]["bindingStatus"].is_string()
                && proposal["input"]["track"]["bindingStatus"] != "ready")
                .then(|| crate::interface::queue_resolution::ResolutionFence::capture(app)),
            warm,
            direction,
            result: rx,
            app: Some(app.clone()),
        });
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let result = crate::playback_service::resolve_with_guard(
                &app,
                proposal["input"].clone(),
                || live.load(Ordering::Acquire),
            )
            .await;
            let result = result.map_err(|e| e.code.to_owned()).and_then(|mut r| {
                if !r["url"].is_string() {
                    return Err("不可用的队列项".into());
                }
                r["recovery"] = json!(direction == 0);
                r["deck"] = proposal["deck"].clone();
                r["bounds"] = proposal["input"]["track"]["bounds"].clone();
                Ok(r)
            });
            if let Err(Ok(r)) = tx.send(result)
                && let Some(url) = r["url"].as_str()
            {
                app.state::<MediaProxy>().decide_playback(url, false)
            }
        });
        Ok(())
    }
    pub(super) async fn complete(&mut self, app: &AppHandle) -> Result<(), String> {
        let Some(task) = self.pending.as_mut() else {
            return Ok(());
        };
        if task.warm {
            return Ok(());
        }
        let result = match task.result.try_recv() {
            Ok(r) => r,
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => return Ok(()),
            Err(_) => Err("队列解析已取消".into()),
        };
        let resolved = self.pending.take().unwrap();
        let mut plan = result?;
        if resolved.authority.as_ref().is_some_and(|a| a.revoked()) || !resolved.valid(&self.queue)
        {
            if let Some(url) = plan["url"].as_str() {
                app.state::<MediaProxy>().decide_playback(url, false);
            }
            return Err("候选授权或绑定已改变".into());
        }
        if !live(app, &self.account) {
            if let Some(url) = plan["url"].as_str() {
                app.state::<MediaProxy>().decide_playback(url, false);
            }
            return Err("会话失效".into());
        }
        plan["accountSession"] = json!(self.account);
        plan["volume"] = self.volume.clone();
        plan["rate"] = self.state["rate"].clone();
        plan["playing"] = json!(!self.paused);
        plan["action"] = json!("play");
        plan["collectionRef"] = self.queue.header["collectionRef"].clone();
        if let Some(start) = plan["bounds"]["introSeconds"].as_f64() {
            if plan["automaticResume"].is_object() {
                plan["automaticResume"]["introSeconds"] = json!(start)
            } else {
                plan["position"] = json!(start.max(plan["position"].as_f64().unwrap_or(0.)))
            }
        }
        self.expand(&plan);
        self.start(app, &plan).await?;
        self.authority = resolved.authority.clone();
        self.update(app, &plan).await?;
        Ok(())
    }
    pub(super) async fn start(&mut self, app: &AppHandle, request: &Value) -> Result<(), String> {
        let account = request["accountSession"].as_str().ok_or("缺少账号会话")?;
        let url = request["url"].as_str().ok_or("缺少音源")?;
        if !app.state::<MediaProxy>().owns_audio_route(url).await
            || !live(app, account)
            || !request["track"]["id"].is_string()
        {
            return Err("媒体路由或会话已失效".into());
        }
        self.authority = None;
        self.flush(app);
        self.pending = None;
        self.release_lyrics();
        super::controls::set_active(true);
        self.meter = owner::Meter::default();
        self.paused = request["playing"] == false;
        let resumed = request["recovery"] == true
            && self.confirmed
            && self.track["id"] == request["track"]["id"];
        self.retried = request["recovery"] == true;
        self.confirmed = false;
        self.finished = false;
        self.warmed = false;
        self.collection = request["collectionRef"].clone();
        self.volume = request["volume"].clone();
        self.proposal = request["deck"].clone();
        self.renew = resumed || self.track.is_null() && self.renew;
        self.track = request["track"].clone();
        self.queue.adopt_binding(&self.track);
        if let Some(row) = self.queue.row(&self.track).cloned() {
            queue::merge_queue_binding(&mut self.track, &row);
            self.bounds = queue::bounds_from_value(&row);
            self.end = self
                .bounds
                .and_then(|b| b.end_ms)
                .map(|ms| ms as f64 / 1000.0);
            if !self.proposal.is_object() && self.queue.header["shuffled"] == true {
                self.proposal = self.queue.choose(&self.track, 0, false)["deck"].clone();
            }
        } else {
            self.bounds = queue::bounds_from_value(&self.track);
            self.end = self
                .bounds
                .and_then(|b| b.end_ms)
                .map(|ms| ms as f64 / 1000.0);
        }
        if self.engine.is_empty() {
            self.engine = uuid::Uuid::new_v4().to_string();
        }
        self.finish_swap(app, false);
        self.upgrade = request["upgradeUrl"].as_str().map(str::to_owned);
        self.account = account.into();
        if !resumed {
            self.session = uuid::Uuid::new_v4().to_string();
        }
        self.revision += 1;
        self.url = url.to_owned();
        self.diagnostic = request["diagnosticId"].clone();
        self.state = Value::Null;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn task(natural: bool, warm: bool) -> Pending {
        Pending {
            live: Arc::new(AtomicBool::new(true)),
            direction: 1,
            warm,
            natural,
            retry: false,
            authority: None,
            policy: json!({}),
            target: json!({"id":"B"}),
            result: tokio::sync::oneshot::channel().1,
            app: None,
        }
    }
    #[test]
    fn offline_switch_invalidates_a_late_resolution_but_version_only_refresh_does_not() {
        let mut s = Service::default();
        let page = |v, offline| json!({"owner":"doc","version":v,"offlineOnly":offline,"tracks":[{"id":"A"},{"id":"B"}]});
        s.queue.page_for(page(1, false), |_| true).unwrap();
        let mut work = task(false, false);
        work.policy = s.queue.resolution_policy();
        let token = work.live.clone();
        s.pending = Some(work);
        s.queue.page_for(page(2, false), |_| true).unwrap();
        assert_eq!(s.refresh_intent(), None);
        assert!(token.load(Ordering::Acquire));
        s.queue.page_for(page(3, true), |_| true).unwrap();
        assert!(!s.pending.as_ref().unwrap().valid(&s.queue));
        assert_eq!(s.refresh_intent(), Some((1, false)));
        assert!(!token.load(Ordering::Acquire));
        assert!(s.pending.is_none());
        assert_eq!(s.queue.resolution_policy()["offlineOnly"], true);
    }
    #[test]
    fn mirror_refresh_keeps_real_advances_and_invalidates_only_the_target() {
        for natural in [false, true] {
            let mut s = Service {
                pending: Some(task(natural, false)),
                paused: true,
                ..Default::default()
            };
            let token = s.pending.as_ref().unwrap().live.clone();
            let page = |v, tracks| json!({"version":v,"owner":"active","tracks":tracks});
            for v in [1, 2] {
                assert!(
                    s.queue
                        .page_for(page(v, json!([{"id":"A"},{"id":"B"}])), |_| true)
                        .unwrap()
                );
                assert_eq!(s.refresh_intent(), None);
                assert!(token.load(Ordering::Acquire) && s.paused);
            }
            s.enqueue_step(1, false, false);
            assert_eq!(s.queued_steps, if natural { 0 } else { 1 });
            s.queue
                .page_for(page(3, json!([{"id":"A"},{"id":"C"}])), |_| true)
                .unwrap();
            assert_eq!(s.refresh_intent(), Some((1, natural)));
            assert!(!token.load(Ordering::Acquire));
            s.pending = Some(task(natural, false));
            s.pending.as_mut().unwrap().retry = true;
            assert!(s.refresh_intent().is_none() && s.finished && s.paused);
            s.pending = Some(task(natural, true));
            assert!(s.refresh_intent().is_none() && s.pending.is_none());
        }
        assert!(!accept_command(
            "B",
            &json!({"action":"stop","expectedSession":"A"})
        ));
        assert!(accept_command(
            "B",
            &json!({"action":"stop","expectedSession":"B"})
        ));
    }
}
