use super::{
    Budget, Ctx, Function, Module, Outbox, PluginFailure, Promise, Value,
    codec::{self, CodecControl, NativeCodecStats},
    logging::{self, LogState},
    protocol::{SOURCE_LIMIT, StandardInvocation, UI_LIMIT},
};
use rquickjs::{Object, Value as JsValue, function::Func};
use serde_json::json;
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::Arc,
};

const STANDARD_BOOT: &str = "bilimusic/standard-ui.mjs";

struct StandardBridge<'js> {
    complete: Function<'js>,
    cancel_pending: Function<'js>,
    count: Function<'js>,
    set_invocation: Function<'js>,
    resolved: Function<'js>,
    activate_page: Function<'js>,
    suspend_page: Function<'js>,
    close_page: Function<'js>,
    run_timer: Function<'js>,
    prepare_normal_task: Function<'js>,
    begin_frame_tick: Function<'js>,
    end_frame_tick: Function<'js>,
    flush_notifications: Function<'js>,
    begin_entry_load: Function<'js>,
    finish_entry_load: Function<'js>,
    page_failed: Function<'js>,
    is_active: Function<'js>,
    take_failure: Function<'js>,
}

/// An opening page owns one reservation in `Pages::opening` until its handler
/// is installed. The reservation keeps concurrent opens from sharing a page or
/// crossing the four-page limit while the factory runs asynchronously.
pub(super) struct StandardOpen<'js> {
    page: String,
    reservation: u64,
    handler: Option<Function<'js>>,
    data: Option<JsValue<'js>>,
}

impl<'js> StandardOpen<'js> {
    pub(super) fn page(&self) -> &str {
        &self.page
    }

    pub(super) fn reservation(&self) -> u64 {
        self.reservation
    }

    pub(super) fn is_factory(&self) -> bool {
        self.handler.is_none() && self.data.is_some()
    }

    pub(super) fn is_handler(&self) -> bool {
        self.handler.is_some()
    }

    pub(super) fn take_data(&mut self) -> Option<JsValue<'js>> {
        self.data.take()
    }

    pub(super) fn set_handler(&mut self, handler: Function<'js>) {
        self.handler = Some(handler);
    }

    pub(super) fn take_handler(&mut self) -> Option<Function<'js>> {
        self.handler.take()
    }
}

pub(super) struct StandardJob<'js> {
    pub(super) promise: Promise<'js>,
    pub(super) opening: Option<StandardOpen<'js>>,
    pub(super) page: String,
    pub(super) generation: Option<u64>,
}

pub(super) struct Pages<'js> {
    factories: HashMap<String, Function<'js>>,
    instances: HashMap<String, Function<'js>>,
    opening: HashMap<String, u64>,
    next_reservation: u64,
    mode: Rc<Cell<u8>>,
    stats: Arc<NativeCodecStats>,
    logs: Rc<LogState>,
    text_mode: Option<Function<'js>>,
    initialized: bool,
    outbox: Rc<RefCell<Outbox>>,
    bridge: Option<StandardBridge<'js>>,
}

impl<'js> Pages<'js> {
    pub(super) fn new(
        mode: Rc<Cell<u8>>,
        stats: Arc<NativeCodecStats>,
        logs: Rc<LogState>,
        outbox: Rc<RefCell<Outbox>>,
    ) -> Self {
        Self {
            factories: HashMap::new(),
            instances: HashMap::new(),
            opening: HashMap::new(),
            next_reservation: 0,
            mode,
            stats,
            logs,
            text_mode: None,
            initialized: false,
            outbox,
            bridge: None,
        }
    }

    fn apply_mode(&self) -> rquickjs::Result<()> {
        if let Some(hook) = &self.text_mode {
            hook.call::<_, ()>((u32::from(self.mode.get()),))?;
        }
        Ok(())
    }

    fn ensure_initialized(&mut self, ctx: &Ctx<'js>, budget: &Budget) -> Result<(), PluginFailure> {
        if self.initialized {
            return Ok(());
        }
        codec::install(
            ctx,
            CodecControl::from_budget(budget),
            Arc::clone(&self.stats),
        )
        .map_err(|_| budget.failure(ctx))?;
        logging::install_natives(ctx, Rc::clone(&self.logs)).map_err(|_| budget.failure(ctx))?;
        self.text_mode = codec::install_text_hook(ctx).map_err(|_| budget.failure(ctx))?;
        let pending = Rc::clone(&self.outbox);
        ctx.globals()
            .set(
                "__bilimusicStandardSend",
                Func::from(move |frame: String| pending.borrow_mut().push(frame)),
            )
            .map_err(|_| budget.failure(ctx))?;
        // The shared Preact options object must exist before the host hooks are
        // installed in standard_ui.mjs. QuickJS keeps the module instance for
        // later `import "preact"` requests from page bundles.
        let (preact, promise) = Module::declare(ctx.clone(), super::PREACT, super::PREACT_SOURCE)
            .and_then(|module| module.eval())
            .map_err(|_| budget.failure(ctx))?;
        promise.finish::<()>().map_err(|_| budget.failure(ctx))?;
        let options = preact
            .get::<_, Object>("options")
            .map_err(|_| budget.failure(ctx))?;
        ctx.globals()
            .set("__bilimusicPreactOptions", options)
            .map_err(|_| budget.failure(ctx))?;
        let (boot, promise) = Module::declare(
            ctx.clone(),
            STANDARD_BOOT,
            include_str!("../standard_ui.mjs"),
        )
        .and_then(|module| module.eval())
        .map_err(|_| budget.failure(ctx))?;
        promise.finish::<()>().map_err(|_| budget.failure(ctx))?;
        self.bridge = Some(StandardBridge {
            complete: boot.get("complete").map_err(|_| budget.failure(ctx))?,
            cancel_pending: boot.get("cancelPending").map_err(|_| budget.failure(ctx))?,
            count: boot.get("count").map_err(|_| budget.failure(ctx))?,
            set_invocation: boot.get("setInvocation").map_err(|_| budget.failure(ctx))?,
            resolved: boot.get("resolved").map_err(|_| budget.failure(ctx))?,
            activate_page: boot.get("activatePage").map_err(|_| budget.failure(ctx))?,
            suspend_page: boot.get("suspendPage").map_err(|_| budget.failure(ctx))?,
            close_page: boot.get("closePage").map_err(|_| budget.failure(ctx))?,
            run_timer: boot.get("runTimer").map_err(|_| budget.failure(ctx))?,
            prepare_normal_task: boot
                .get("prepareNormalTask")
                .map_err(|_| budget.failure(ctx))?,
            begin_frame_tick: boot
                .get("beginFrameTick")
                .map_err(|_| budget.failure(ctx))?,
            end_frame_tick: boot.get("endFrameTick").map_err(|_| budget.failure(ctx))?,
            flush_notifications: boot
                .get("flushPendingNotifications")
                .map_err(|_| budget.failure(ctx))?,
            begin_entry_load: boot
                .get("beginEntryLoad")
                .map_err(|_| budget.failure(ctx))?,
            finish_entry_load: boot
                .get("finishEntryLoad")
                .map_err(|_| budget.failure(ctx))?,
            page_failed: boot.get("pageFailed").map_err(|_| budget.failure(ctx))?,
            is_active: boot.get("isActive").map_err(|_| budget.failure(ctx))?,
            take_failure: boot
                .get("takeTaskFailure")
                .map_err(|_| budget.failure(ctx))?,
        });
        self.initialized = true;
        self.apply_mode().map_err(|_| budget.failure(ctx))?;
        Ok(())
    }

    fn factory(
        &mut self,
        ctx: &Ctx<'js>,
        path: String,
        code: String,
        budget: &Budget,
    ) -> Result<Function<'js>, PluginFailure> {
        if code.is_empty()
            || code.len() > SOURCE_LIMIT
            || !path.starts_with("code/")
            || !path.ends_with(".js")
        {
            return Err(PluginFailure::new("invalid_argument", "标准页入口无效"));
        }
        // Paths are resolved by the host against this instance's immutable signed package.
        if let Some(cached) = self.factories.get(&path) {
            return Ok(cached.clone());
        }
        let Some(bridge) = &self.bridge else {
            return Err(PluginFailure::new("internal", "标准页面运行时未初始化"));
        };
        bridge
            .begin_entry_load
            .call::<_, ()>(())
            .map_err(|_| budget.failure(ctx))?;
        let loaded = Module::declare(ctx.clone(), path.clone(), code)
            .and_then(|module| module.eval())
            .and_then(|(entry, ready)| {
                ready.finish::<()>()?;
                Ok(entry)
            })
            .map_err(|_| budget.failure(ctx));
        // Even when evaluation throws (or fails to parse), the entry is checked
        // for its build marker so partially executed old code cannot escape
        // contamination handling.
        if let Some(bridge) = &self.bridge {
            let _ = bridge.finish_entry_load.call::<_, String>(());
        }
        let entry = loaded?;
        let factory = entry
            .get::<_, Function>("default")
            .map_err(|_| budget.failure(ctx))?;
        self.factories.insert(path, factory.clone());
        Ok(factory)
    }

    fn set_invocation_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        invocation: Option<u64>,
        page: Option<&str>,
        generation: Option<u64>,
        message: bool,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .set_invocation
            .call::<_, ()>((invocation, page.map(str::to_owned), generation, message))
            .map_err(|_| budget.failure(ctx))
    }

    fn activate_page_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        page: &str,
        generation: Option<u64>,
    ) -> Result<bool, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(false);
        };
        bridge
            .activate_page
            .call::<_, bool>((page, generation))
            .map_err(|_| budget.failure(ctx))
    }

    fn suspend_page_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        page: &str,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .suspend_page
            .call::<_, ()>((page,))
            .map_err(|_| budget.failure(ctx))
    }

    fn close_page_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        page: &str,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .close_page
            .call::<_, ()>((page,))
            .map_err(|_| budget.failure(ctx))
    }

    fn resolved_value_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        value: JsValue<'js>,
    ) -> Result<Promise<'js>, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Err(stale());
        };
        bridge
            .resolved
            .call::<_, Promise>((value,))
            .map_err(|_| budget.failure(ctx))
    }

    fn resolved_js(&self, ctx: &Ctx<'js>, budget: &Budget) -> Result<Promise<'js>, PluginFailure> {
        self.resolved_value_js(ctx, budget, JsValue::new_null(ctx.clone()))
    }

    fn run_timer_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        id: u64,
    ) -> Result<Promise<'js>, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Err(stale());
        };
        bridge
            .run_timer
            .call::<_, Promise>((id,))
            .map_err(|_| budget.failure(ctx))
    }

    fn page_failed_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        page: &str,
    ) -> Result<bool, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(false);
        };
        bridge
            .page_failed
            .call::<_, bool>((page,))
            .map_err(|_| budget.failure(ctx))
    }

    fn take_failure_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
    ) -> Result<Option<PluginFailure>, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(None);
        };
        let raw: Option<String> = bridge
            .take_failure
            .call::<_, Option<String>>(())
            .map_err(|_| budget.failure(ctx))?;
        let Some(raw) = raw else {
            return Ok(None);
        };
        let value: Value = serde_json::from_str(&raw).map_err(|_| PluginFailure::protocol())?;
        let code = value["code"].as_str().unwrap_or("internal");
        let message = value["message"].as_str().unwrap_or("标准页面运行时异常");
        Ok(Some(PluginFailure::new(code, message)))
    }

    pub(super) fn take_failure(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
    ) -> Result<Option<PluginFailure>, PluginFailure> {
        self.take_failure_js(ctx, budget)
    }

    fn prepare_normal_task_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        kind: &str,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        let raw: String = bridge
            .prepare_normal_task
            .call::<_, String>(())
            .map_err(|_| budget.failure(ctx))?;
        let value: Value = serde_json::from_str(&raw).map_err(|_| PluginFailure::protocol())?;
        if let Some(failure) = self.take_failure_js(ctx, budget)? {
            let _ = self.flush_notifications(ctx, budget);
            return Err(failure);
        }
        let remaining = value["remaining"].as_bool().unwrap_or(false);
        if remaining && !matches!(kind, "cancel" | "suspend" | "close") {
            let _ = self.flush_notifications(ctx, budget);
            return Err(PluginFailure::new(
                "internal",
                "标准页面运行时仍有未完成的渲染",
            ));
        }
        Ok(())
    }

    pub(super) fn flush_notifications(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .flush_notifications
            .call::<_, ()>(())
            .map_err(|_| budget.failure(ctx))
    }

    pub(super) fn start(
        &mut self,
        ctx: &Ctx<'js>,
        input: Value,
        invocation: Option<u64>,
        budget: &Budget,
    ) -> Result<StandardJob<'js>, PluginFailure> {
        self.apply_mode().map_err(|_| budget.failure(ctx))?;
        let StandardInvocation {
            page,
            entry,
            source,
            message,
            generation,
        } = serde_json::from_value(input).map_err(|_| PluginFailure::protocol())?;
        let kind = message["kind"]
            .as_str()
            .ok_or_else(PluginFailure::protocol)?;
        let encoded = message.to_string();
        if page.is_empty() || page.len() > 128 || encoded.len() > UI_LIMIT {
            return Err(PluginFailure::new("limit_exceeded", "标准页消息过大"));
        }
        self.ensure_initialized(ctx, budget)?;
        let message_context = matches!(
            kind,
            "open" | "state" | "event" | "ack" | "resync" | "render" | "cancel" | "resume"
        );
        self.set_invocation_js(
            ctx,
            budget,
            invocation,
            Some(&page),
            generation,
            message_context,
        )?;
        if self.page_failed_js(ctx, budget, &page)? {
            return Err(stale());
        }
        let mut remount_required = false;
        if matches!(kind, "open" | "resume") {
            remount_required = self.activate_page_js(ctx, budget, &page, generation)?;
        }
        self.prepare_normal_task_js(ctx, budget, kind)?;
        let data = ctx.json_parse(encoded).map_err(|_| budget.failure(ctx))?;
        let handler = match kind {
            "open" => {
                let entry = entry.ok_or_else(stale)?;
                let source = source.ok_or_else(stale)?;
                if self.instances.contains_key(&page)
                    || self.opening.contains_key(&page)
                    || self.instances.len() + self.opening.len() >= 4
                {
                    return Err(PluginFailure::new("busy", "标准页面已打开或超限"));
                }
                let factory = match self.factory(ctx, entry, source, budget) {
                    Ok(factory) => factory,
                    Err(failure) => {
                        let _ = self.close_page_js(ctx, budget, &page);
                        let _ = self.flush_notifications(ctx, budget);
                        return Err(failure);
                    }
                };
                let state = ctx
                    .json_parse(message["value"].to_string())
                    .map_err(|_| budget.failure(ctx))?;
                let reservation = self.next_reservation;
                self.next_reservation = self.next_reservation.wrapping_add(1);
                self.opening.insert(page.clone(), reservation);
                let promise = match factory.call::<_, Promise>((page.clone(), state)) {
                    Ok(promise) => promise,
                    Err(_) => {
                        self.opening.remove(&page);
                        let _ = self.close_page_js(ctx, budget, &page);
                        let _ = self.flush_notifications(ctx, budget);
                        return Err(budget.failure(ctx));
                    }
                };
                return Ok(StandardJob {
                    promise,
                    opening: Some(StandardOpen {
                        page: page.clone(),
                        reservation,
                        handler: None,
                        data: Some(data),
                    }),
                    page,
                    generation,
                });
            }
            "close" => {
                self.close_page_js(ctx, budget, &page)?;
                if let Some(handler) = self.instances.remove(&page) {
                    handler
                } else if self.opening.remove(&page).is_some() {
                    // Closing an opening page releases its reservation and
                    // makes its late handler completion stale. No handler was
                    // registered yet, so acknowledge the close directly.
                    let promise = self.resolved_js(ctx, budget)?;
                    return Ok(StandardJob {
                        promise,
                        opening: None,
                        page,
                        generation,
                    });
                } else {
                    return Err(stale());
                }
            }
            "suspend" | "resume" => {
                if kind == "suspend" {
                    self.suspend_page_js(ctx, budget, &page)?;
                } else if !self.instances.contains_key(&page) {
                    return Err(stale());
                }
                let value = if kind == "resume" {
                    ctx.json_parse(json!({"remountRequired": remount_required}).to_string())
                        .map_err(|_| budget.failure(ctx))?
                } else {
                    JsValue::new_null(ctx.clone())
                };
                let promise = self.resolved_value_js(ctx, budget, value)?;
                return Ok(StandardJob {
                    promise,
                    opening: None,
                    page,
                    generation,
                });
            }
            "timer" => {
                let timer_id = message["id"]
                    .as_u64()
                    .filter(|id| *id > 0)
                    .ok_or_else(PluginFailure::protocol)?;
                if !self.instances.contains_key(&page) && !self.opening.contains_key(&page) {
                    let promise = self.resolved_js(ctx, budget)?;
                    return Ok(StandardJob {
                        promise,
                        opening: None,
                        page,
                        generation,
                    });
                }
                let promise = self.run_timer_js(ctx, budget, timer_id)?;
                return Ok(StandardJob {
                    promise,
                    opening: None,
                    page,
                    generation,
                });
            }
            "event" | "state" | "ack" | "resync" | "render" | "cancel" => {
                self.instances.get(&page).cloned().ok_or_else(stale)?
            }
            _ => return Err(PluginFailure::protocol()),
        };
        let promise = match handler.call::<_, Promise>((data,)) {
            Ok(promise) => promise,
            Err(_) => {
                let _ = self.flush_notifications(ctx, budget);
                return Err(budget.failure(ctx));
            }
        };
        Ok(StandardJob {
            promise,
            opening: None,
            page,
            generation,
        })
    }

    pub(super) fn start_frame(
        &mut self,
        ctx: &Ctx<'js>,
        args: Value,
        invocation: Option<u64>,
        budget: &Budget,
    ) -> Result<StandardJob<'js>, PluginFailure> {
        self.apply_mode().map_err(|_| budget.failure(ctx))?;
        self.ensure_initialized(ctx, budget)?;
        self.set_invocation_js(ctx, budget, invocation, None, None, false)?;
        let Some(bridge) = &self.bridge else {
            return Err(PluginFailure::new("internal", "标准页面运行时未初始化"));
        };
        let encoded = args.to_string();
        if encoded.len() > UI_LIMIT {
            return Err(PluginFailure::new("limit_exceeded", "标准页帧参数过大"));
        }
        let value: JsValue = match bridge.begin_frame_tick.call::<_, JsValue>((encoded,)) {
            Ok(value) => value,
            Err(_) => {
                let _ = self.end_frame(ctx, budget);
                return Err(budget.failure(ctx));
            }
        };
        if let Some(text) = value.as_string() {
            let text = match text.to_string() {
                Ok(text) => text,
                Err(_) => {
                    let _ = self.end_frame(ctx, budget);
                    return Err(budget.failure(ctx));
                }
            };
            if let Ok(parsed) = serde_json::from_str::<Value>(&text)
                && parsed.get("error").is_some()
            {
                let _ = self.end_frame(ctx, budget);
                return Err(PluginFailure::new("internal", "标准页面运行时不可用"));
            }
        }
        if let Some(failure) = self.take_failure_js(ctx, budget)? {
            let _ = self.end_frame(ctx, budget);
            return Err(failure);
        }
        let promise = self.resolved_js(ctx, budget)?;
        Ok(StandardJob {
            promise,
            opening: None,
            page: String::new(),
            generation: None,
        })
    }

    pub(super) fn end_frame(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
    ) -> Result<Value, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Err(PluginFailure::new("internal", "标准页面运行时未初始化"));
        };
        let raw: String = bridge
            .end_frame_tick
            .call::<_, String>(())
            .map_err(|_| budget.failure(ctx))?;
        let parsed: Value = serde_json::from_str(&raw).map_err(|_| PluginFailure::protocol())?;
        let touched = parsed["touched"].as_array().cloned().unwrap_or_default();
        let mut clean = Vec::new();
        let mut seen = HashSet::new();
        for item in touched {
            let Some(page) = item["page"].as_str() else {
                continue;
            };
            let Some(generation) = item["generation"].as_u64() else {
                continue;
            };
            let active = bridge
                .is_active
                .call::<_, bool>((page.to_owned(), generation))
                .unwrap_or(false);
            if !active {
                continue;
            }
            if seen.insert((page.to_owned(), generation)) {
                clean.push(json!({"page": page, "generation": generation}));
            }
        }
        Ok(json!({
            "touched": clean,
            "pending": parsed["pending"].as_bool().unwrap_or(false),
            "worked": parsed["worked"].as_bool().unwrap_or(false),
        }))
    }

    pub(super) fn finish_opening(
        &mut self,
        page: &str,
        reservation: u64,
        handler: Function<'js>,
    ) -> bool {
        if self.opening.get(page) != Some(&reservation) || self.instances.contains_key(page) {
            return false;
        }
        self.opening.remove(page);
        self.instances.insert(page.to_owned(), handler);
        true
    }

    pub(super) fn release_opening(&mut self, page: &str, reservation: u64) {
        if self.opening.get(page) == Some(&reservation) {
            self.opening.remove(page);
        }
    }

    pub(super) fn set_invocation(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        invocation: Option<u64>,
        page: Option<&str>,
        generation: Option<u64>,
        message: bool,
    ) -> Result<(), PluginFailure> {
        self.set_invocation_js(ctx, budget, invocation, page, generation, message)
    }

    pub(super) fn close_page_best_effort(&mut self, _ctx: &Ctx<'js>, page: &str) {
        let Some(bridge) = &self.bridge else {
            return;
        };
        let _ = bridge.close_page.call::<_, ()>((page,));
    }

    pub(super) fn complete(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        id: u64,
        succeeded: bool,
        payload: &str,
    ) -> Result<bool, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(false);
        };
        bridge
            .complete
            .call::<_, bool>((id, succeeded, payload))
            .map_err(|_| budget.failure(ctx))
    }

    pub(super) fn cancel_pending(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        code: &str,
        message: &str,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .cancel_pending
            .call::<_, usize>((code, message))
            .map(|_| ())
            .map_err(|_| budget.failure(ctx))
    }

    pub(super) fn pending_count(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        requests_only: bool,
    ) -> Result<usize, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(0);
        };
        bridge
            .count
            .call::<_, usize>((requests_only,))
            .map_err(|_| budget.failure(ctx))
    }
}

pub(super) fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "标准页面实例已失效")
}
