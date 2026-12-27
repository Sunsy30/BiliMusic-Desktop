use super::{
    Budget, Ctx, Function, Module, Outbox, PluginFailure, Promise, Value,
    codec::{self, CodecControl, NativeCodecStats},
    logging::{self, LogState},
    protocol::{SOURCE_LIMIT, StandardInvocation, UI_LIMIT},
};
use rquickjs::{Value as JsValue, function::Func};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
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
}

pub(super) fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "标准页面实例已失效")
}

impl<'js> Pages<'js> {
    fn factory(
        &mut self,
        ctx: &Ctx<'js>,
        path: String,
        code: String,
        invocation: Option<u64>,
        budget: &Budget,
        page: &str,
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
        if !self.initialized {
            codec::install(
                ctx,
                CodecControl::from_budget(budget),
                Arc::clone(&self.stats),
            )
            .map_err(|_| budget.failure(ctx))?;
            logging::install_natives(ctx, Rc::clone(&self.logs))
                .map_err(|_| budget.failure(ctx))?;
            self.text_mode = codec::install_text_hook(ctx).map_err(|_| budget.failure(ctx))?;
            let pending = Rc::clone(&self.outbox);
            ctx.globals()
                .set(
                    "__bilimusicStandardSend",
                    Func::from(move |frame: String| pending.borrow_mut().push(frame)),
                )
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
            });
            self.initialized = true;
            self.apply_mode().map_err(|_| budget.failure(ctx))?;
            self.set_invocation_js(ctx, budget, invocation, Some(page))?;
            self.activate_page_js(ctx, budget, page)?;
        }
        // A factory failure before the page opens must not leave a half-installed bridge.
        if self.bridge.is_none() {
            return Err(PluginFailure::new("internal", "标准页面运行时未初始化"));
        }
        let (entry, ready) = Module::declare(ctx.clone(), path.clone(), code)
            .and_then(|module| module.eval())
            .map_err(|_| budget.failure(ctx))?;
        ready.finish::<()>().map_err(|_| budget.failure(ctx))?;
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
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .set_invocation
            .call::<_, ()>((invocation, page.map(str::to_owned)))
            .map_err(|_| budget.failure(ctx))
    }

    fn activate_page_js(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        page: &str,
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .activate_page
            .call::<_, ()>((page,))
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

    fn resolved_js(&self, ctx: &Ctx<'js>, budget: &Budget) -> Result<Promise<'js>, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Err(stale());
        };
        bridge
            .resolved
            .call::<_, Promise>((JsValue::new_null(ctx.clone()),))
            .map_err(|_| budget.failure(ctx))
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
        } = serde_json::from_value(input).map_err(|_| PluginFailure::protocol())?;
        let kind = message["kind"]
            .as_str()
            .ok_or_else(PluginFailure::protocol)?;
        let encoded = message.to_string();
        if page.is_empty() || page.len() > 128 || encoded.len() > UI_LIMIT {
            return Err(PluginFailure::new("limit_exceeded", "标准页消息过大"));
        }
        if self.bridge.is_some() {
            self.set_invocation_js(ctx, budget, invocation, Some(&page))?;
        }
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
                self.set_invocation_js(ctx, budget, invocation, Some(&page))?;
                self.activate_page_js(ctx, budget, &page)?;
                let factory = match self.factory(ctx, entry, source, invocation, budget, &page) {
                    Ok(factory) => factory,
                    Err(failure) => {
                        let _ = self.close_page_js(ctx, budget, &page);
                        return Err(failure);
                    }
                };
                self.set_invocation_js(ctx, budget, invocation, Some(&page))?;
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
                    });
                } else {
                    return Err(stale());
                }
            }
            "suspend" | "resume" => {
                if kind == "suspend" {
                    self.suspend_page_js(ctx, budget, &page)?;
                } else if self.instances.contains_key(&page) {
                    self.activate_page_js(ctx, budget, &page)?;
                } else {
                    return Err(stale());
                }
                let promise = self.resolved_js(ctx, budget)?;
                return Ok(StandardJob {
                    promise,
                    opening: None,
                    page,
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
                    });
                }
                let promise = self.run_timer_js(ctx, budget, timer_id)?;
                return Ok(StandardJob {
                    promise,
                    opening: None,
                    page,
                });
            }
            "event" | "state" | "ack" | "resync" => {
                self.instances.get(&page).cloned().ok_or_else(stale)?
            }
            _ => return Err(PluginFailure::protocol()),
        };
        let promise = handler
            .call::<_, Promise>((data,))
            .map_err(|_| budget.failure(ctx))?;
        Ok(StandardJob {
            promise,
            opening: None,
            page,
        })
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
    ) -> Result<(), PluginFailure> {
        self.set_invocation_js(ctx, budget, invocation, page)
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
