//! Local NAP-SHELL environment helpers. The runtime binding handles the one
//! readiness signal when this domain is exposed. Other domains never wait for it.

use crate::{Value, ValueExt};
use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

pub use crate::has as supports;

/// Snapshot of the runtime's environment at boot. Check current exposure with
/// [`supports`] even when the snapshot lists a domain.
#[derive(Debug)]
pub struct Environment {
    pub capabilities: Capabilities,
    pub services: Vec<String>,
}

#[derive(Debug)]
pub struct Capabilities {
    pub domains: Vec<String>,
}

type Callback = Box<dyn FnOnce(&Environment)>;
type Slot = Rc<RefCell<Option<Callback>>>;

thread_local! {
    static ENV: OnceCell<Rc<Environment>> = const { OnceCell::new() };
    static HANDLERS: RefCell<Vec<Slot>> = const { RefCell::new(Vec::new()) };
}

/// Read the first environment, or `None` if it has not arrived.
pub fn ready() -> Option<Rc<Environment>> {
    ENV.with(|cell| cell.get().cloned())
}

/// Read the service names. The list is empty until the environment arrives.
pub fn services() -> Vec<String> {
    ready().map(|env| env.services.clone()).unwrap_or_default()
}

/// A handle for cancelling a pending [`on_ready`] callback.
pub struct Subscription(Slot);

impl Subscription {
    pub fn close(self) {
        self.0.borrow_mut().take();
        HANDLERS.with(|list| list.borrow_mut().retain(|slot| !Rc::ptr_eq(&self.0, slot)));
    }
}

/// Register a one-shot callback, invoked immediately if the environment is known.
pub fn on_ready(handler: impl FnOnce(&Environment) + 'static) -> Subscription {
    let slot: Slot = Rc::new(RefCell::new(None));
    if let Some(env) = ready() {
        handler(&env);
    } else {
        slot.replace(Some(Box::new(handler)));
        HANDLERS.with(|list| list.borrow_mut().push(slot.clone()));
    }
    Subscription(slot)
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()?
        .iter()
        .map(|item| item.as_text().map(str::to_owned))
        .collect()
}

// The wasm instance is the endpoint. Install the snapshot before invoking
// handlers, and release the list borrow before callbacks can register or close.
pub(crate) fn retain(message: &Value) -> Option<()> {
    let env = Rc::new(Environment {
        capabilities: Capabilities {
            domains: strings(message.get("capabilities")?.get("domains")?)?,
        },
        services: strings(message.get("services")?)?,
    });
    ENV.with(|cell| cell.set(env.clone())).ok()?;
    for slot in HANDLERS.take() {
        let handler = slot.borrow_mut().take();
        if let Some(f) = handler {
            f(&env);
        }
    }
    Some(())
}
