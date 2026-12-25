use super::{
    Budget, Ctx, Function, Module, Outbox, PluginFailure, Promise, Value,
    codec::{self, CodecControl, NativeCodecStats},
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
}

pub(super) enum StandardOpen<'js> {
    Factory {
        page: String,
        data: JsValue<'js>,
    },
    Handler {
        page: String,
        handler: Function<'js>,
    },
}

pub(super) struct StandardJob<'js> {
    pub(super) promise: Promise<'js>,
    pub(super) opening: Option<StandardOpen<'js>>,
}

pub(super) struct Pages<'js> {
    factories: HashMap<String, Function<'js>>,
    instances: HashMap<String, Function<'js>>,
    mode: Rc<Cell<u8>>,
    stats: Arc<NativeCodecStats>,
    text_mode: Option<Function<'js>>,
    initialized: bool,
    outbox: Rc<RefCell<Outbox>>,
    bridge: Option<StandardBridge<'js>>,
}

impl<'js> Pages<'js> {
    pub(super) fn new(
        mode: Rc<Cell<u8>>,
        stats: Arc<NativeCodecStats>,
        outbox: Rc<RefCell<Outbox>>,
    ) -> Self {
        Self {
            factories: HashMap::new(),
            instances: HashMap::new(),
            mode,
            stats,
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

fn stale() -> PluginFailure {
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
            });
            self.initialized = true;
            self.apply_mode().map_err(|_| budget.failure(ctx))?;
            self.set_invocation_js(ctx, budget, invocation)?;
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
    ) -> Result<(), PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(());
        };
        bridge
            .set_invocation
            .call::<_, ()>((invocation,))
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
            self.set_invocation_js(ctx, budget, invocation)?;
        }
        let data = ctx.json_parse(encoded).map_err(|_| budget.failure(ctx))?;
        let handler = match kind {
            "open" => {
                if self.instances.contains_key(&page) || self.instances.len() >= 4 {
                    return Err(PluginFailure::new("busy", "标准页面已打开或超限"));
                }
                let factory = self.factory(
                    ctx,
                    entry.ok_or_else(stale)?,
                    source.ok_or_else(stale)?,
                    invocation,
                    budget,
                )?;
                self.set_invocation_js(ctx, budget, invocation)?;
                let state = ctx
                    .json_parse(message["value"].to_string())
                    .map_err(|_| budget.failure(ctx))?;
                let promise = factory
                    .call::<_, Promise>((page.clone(), state))
                    .map_err(|_| budget.failure(ctx))?;
                return Ok(StandardJob {
                    promise,
                    opening: Some(StandardOpen::Factory { page, data }),
                });
            }
            "close" => self.instances.remove(&page).ok_or_else(stale)?,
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
        })
    }

    pub(super) fn finish_opening(&mut self, page: String, handler: Function<'js>) {
        self.instances.insert(page, handler);
    }

    pub(super) fn set_invocation(
        &self,
        ctx: &Ctx<'js>,
        budget: &Budget,
        invocation: Option<u64>,
    ) -> Result<(), PluginFailure> {
        self.set_invocation_js(ctx, budget, invocation)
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
    ) -> Result<usize, PluginFailure> {
        let Some(bridge) = &self.bridge else {
            return Ok(0);
        };
        bridge
            .count
            .call::<_, usize>(())
            .map_err(|_| budget.failure(ctx))
    }
}
