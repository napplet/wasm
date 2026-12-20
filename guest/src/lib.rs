//! Rust guest bindings for the experimental WASM Web projection.
//!
//! Implement [`Napplet`] on a default-constructible type and call [`export!`] once.
//! [`send`] and the small domain helpers report synchronous transport acceptance.
//! The runtime delivers NAP results and pushes through [`Napplet::message`].

mod abi;
pub mod convention;
mod inbox;
#[cfg(feature = "intent")]
pub mod intent;
mod pixels;
pub mod shell;
mod value;

pub use abi::{has, present, request_frame, send, ui};
pub use pixels::Pixels;
pub use value::{f32_array, Value, ValueExt};

#[doc(hidden)]
pub use abi::Runtime;

/// Guest state is created at boot. Delivery is serial for the instance.
pub trait Napplet: Default {
    /// Read boot dimensions, scale, times, surface and available domains.
    fn init(&mut self, _boot: Value) {}
    /// Handle a NAP result or push. Validate its fields for the owning domain.
    fn message(&mut self, _message: Value) {}
    /// Handle a surface event such as resize, frame, text or pointerdown.
    fn input(&mut self, _event: Value) {}
}

/// Export the two entry points required by a core wasm32 napplet.
#[macro_export]
macro_rules! export {
    ($guest:ty) => {
        ::std::thread_local! {
            static NAPPLET: ::std::cell::RefCell<$crate::Runtime<$guest>> =
                const { ::std::cell::RefCell::new($crate::Runtime::new()) };
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn napplet_alloc(len: u32) -> *mut u8 {
            NAPPLET.with(|app| app.borrow_mut().alloc(len))
        }

        #[unsafe(no_mangle)]
        pub extern "C" fn napplet_receive(kind: u32, ptr: *mut u8, len: u32) {
            NAPPLET.with(|app| app.borrow_mut().receive(kind, ptr, len))
        }
    };
}

/// Synchronous binding failure. A domain reports its own errors asynchronously.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    Unavailable,
    Invalid,
    OverBudget,
}

impl std::fmt::Display for Error {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(match self {
            Self::Unavailable => "capability or surface unavailable",
            Self::Invalid => "invalid projection value",
            Self::OverBudget => "projection budget exceeded",
        })
    }
}

impl std::error::Error for Error {}

/// Inter-napplet communication.
pub mod inc {
    use crate::{abi::submit, convention, Error, Value};

    /// Emit on an opaque topic or transpose the query of a convention URI.
    pub fn emit(topic: &str, payload: Option<Value>) -> Result<(), Error> {
        let (topic, payload) = if topic.starts_with("napplet:") {
            let normalized = convention::normalize(topic, payload)?;
            (normalized.name, normalized.payload)
        } else {
            (topic, payload)
        };
        let mut fields = vec![
            ("type".into(), "inc.emit".into()),
            ("topic".into(), topic.into()),
        ];
        if let Some(payload) = payload {
            fields.push(("payload".into(), payload));
        }
        submit(&Value::Map(fields))
    }

    /// Keep the runtime-assigned channel ID opaque.
    pub mod channel {
        pub use crate::inbox::{ChannelHandle, Inbox, Opening};
        use crate::{abi::submit, record, Error, Value};

        /// Request a channel to an opaque endpoint. Match the result by `id`.
        pub fn open(id: &str, target: &str) -> Result<(), Error> {
            submit(&record! { "type" => "inc.channel.open", "id" => id, "target" => target })
        }

        /// Emit on an open channel.
        pub fn emit(channel_id: &str, payload: impl Into<Value>) -> Result<(), Error> {
            submit(&record! {
                "type" => "inc.channel.emit", "channelId" => channel_id, "payload" => payload
            })
        }

        /// Request channel closure. The terminal push is `inc.channel.closed`.
        pub fn close(channel_id: &str) -> Result<(), Error> {
            submit(&record! { "type" => "inc.channel.close", "channelId" => channel_id })
        }
    }
}

/// Theme query from NAP-THEME. The runtime can also push `theme.changed`.
pub mod theme {
    use super::{abi::submit, record, Error};

    /// Correlate the eventual `theme.get.result` using this request ID.
    pub fn get(id: &str) -> Result<(), Error> {
        submit(&record! { "type" => "theme.get", "id" => id })
    }
}
