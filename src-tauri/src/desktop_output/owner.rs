//! Trusted confirmation uses exactly the mobile handoff transaction.
use super::*;
use crate::infrastructure::database::Database;
pub(super) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Default)]
pub(super) struct Timer {
    pub deadline: i64,
    pub duration: i64,
    pub after: bool,
    pub expired: bool,
}
impl Timer {
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn set(&mut self, action: &str, value: f64) {
        self.set_with_deadline(action, value, None);
    }
    pub fn set_request(&mut self, action: &str, request: &Value) {
        let value = request["value"].as_f64().unwrap_or_default();
        let deadline = request["deadline"].as_i64().filter(|d| *d > 0);
        self.set_with_deadline(action, value, deadline);
    }
    fn set_with_deadline(&mut self, action: &str, value: f64, explicit_deadline: Option<i64>) {
        self.after = action == "sleepAfterTrack";
        self.expired = false;
        if action == "sleepStart" {
            self.duration = value.clamp(1., 86400.) as i64
        }
        self.deadline = if action == "sleepStart" {
            explicit_deadline.unwrap_or_else(|| now() + self.duration * 1000)
        } else if action == "sleepRepeat" {
            now() + self.duration * 1000
        } else {
            0
        };
    }
    pub fn due(&mut self, time: i64, ended: bool) -> bool {
        if self.deadline > 0 && time >= self.deadline || ended && self.after {
            self.deadline = 0;
            self.after = false;
            self.expired = true;
            return true;
        }
        false
    }
}
#[derive(Default)]
pub(super) struct Meter {
    last: Option<(std::time::Instant, f64)>,
    pub seconds: f64,
}
impl Meter {
    pub fn sample(&mut self, v: &Value, seek: bool) {
        let p = v["position"].as_f64().unwrap_or(0.);
        let t = std::time::Instant::now();
        if !seek && let Some((last, prev)) = self.last {
            let delta = (p - prev) / v["rate"].as_f64().unwrap_or(1.).max(0.75);
            let wall = t.duration_since(last).as_secs_f64();
            if delta > 0. && delta <= wall + 0.08 {
                self.seconds += delta.min(wall)
            }
        }
        self.last = (!seek && v["advancing"] == true).then_some((t, p));
    }
}
impl Service {
    pub(super) fn commit(&mut self, app: &AppHandle, p: f64) -> bool {
        let mut track = self.track.clone();
        if let Some(row) = self.queue.row(&track) {
            let binding = if row["queueEntryId"].is_string() {
                row
            } else {
                &row["checkpointBinding"]
            };
            if binding.is_object() {
                for k in ["queueEntryId", "queueRevision", "queueId", "bindingVersion"] {
                    track[k] = binding[k].clone()
                }
            }
        } else if self.confirmed {
            return true;
        }
        let id = track["id"].as_str().unwrap_or_default();
        let mut slot = Some(
            json!({"ticket":self.session,"track":track,"record":!self.confirmed&&!self.renew,"accountSession":self.account}),
        );
        let mut receipt = json!({"ticket":self.session,"owner":format!("{}:{}",self.engine,self.session),"position":p});
        if self.queue.header["shuffled"] == true && self.proposal.is_object() {
            receipt["shuffleState"] = self.proposal.clone()
        }
        let db = app.state::<Database>();
        let ok = db
            .write_high(|c| {
                crate::playback_service::accept(c, &mut slot, &self.account, id, &receipt)
                    .unwrap_or(false)
            })
            .unwrap_or(false);
        if ok && !self.confirmed {
            let header = &self.queue.header;
            let inserted = header["playNextEntries"]
                .as_array()
                .is_some_and(|q| q.iter().any(|e| e["id"] == queue::key(&self.track)));
            if header["playlistKey"].is_string()
                && !inserted
                && !self.renew
                && track["source"]["provider"] == "bilibili"
            {
                self.playlist = json!({"key":header["playlistKey"],"id":id,"bvid":track["source"]["bvid"],"session":self.session});
            }
            self.queue.confirmed(&self.track, &self.proposal);
            app.state::<MediaProxy>().decide_playback_plan(
                &self.url,
                self.upgrade.as_deref(),
                true,
            );
            self.confirmed = true;
        }
        ok
    }
    pub(super) fn flush(&mut self, app: &AppHandle) {
        if !self.confirmed {
            return;
        }
        let p = self.state["position"].as_f64().unwrap_or(0.);
        self.commit(app, p);
        let time = now();
        let id = self.track["id"].as_str().unwrap_or_default().to_owned();
        crate::playback_service::save_position(
            app,
            &self.account,
            &id,
            p,
            time,
            self.collection.as_str(),
        );
        let seconds = std::mem::take(&mut self.meter.seconds);
        if seconds > 0. {
            let (app, scope, session) = (app.clone(), self.account.clone(), self.session.clone());
            tauri::async_runtime::spawn(async move {
                if crate::interface::media::record(
                    &app,
                    &scope,
                    &id,
                    seconds,
                    Some(time),
                    Some(&session),
                )
                .await
                .is_err()
                {
                    let _ = crate::interface::media::record(
                        &app,
                        &scope,
                        &id,
                        seconds,
                        Some(time),
                        Some(&session),
                    )
                    .await;
                }
            });
        }
    }
}
#[test]
fn sleep_and_seek_are_consumed_once() {
    let mut timer = Timer::default();
    timer.set("sleepAfterTrack", 0.);
    assert!(!timer.due(now(), false));
    assert!(timer.due(now(), true));
    assert!(!timer.due(now(), true));
    let mut meter = Meter::default();
    meter.sample(&json!({"advancing":true,"position":1}), false);
    meter.sample(&json!({"advancing":true,"position":1.03}), true);
    assert_eq!(meter.seconds, 0.);
}

#[test]
fn wake_cannot_revive_a_paused_or_expired_session() {
    let mut s = Service::default();
    assert!(s.may_output("sample"));
    s.paused = true;
    assert!(!s.may_output("sample"));
    s.paused = false;
    s.timer.deadline = 100;
    assert!(s.timer.due(101, false));
    assert!(!s.may_output("sample"));
    assert!(!s.timer.due(110, false));
    assert!(!s.may_output("sample"));
}
