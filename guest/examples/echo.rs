//! Headless INC example. Respond only to requests and preserve the CBOR payload.
use napplet_wasm::{inc, record, shell, Napplet, Value, ValueExt};

#[derive(Default)]
struct Echo;

impl Napplet for Echo {
    fn message(&mut self, message: Value) {
        if message.text("type") != Some("inc.channel.event") {
            return;
        }
        let (Some(channel), Some(payload)) = (message.text("channelId"), message.get("payload"))
        else {
            return;
        };
        if payload.text("type") != Some("echo") {
            return;
        }
        if let Some(value) = payload.get("value") {
            inc::channel::emit(
                channel,
                record! {
                    "type" => "response",
                    "value" => value.clone(),
                    "ready" => shell::ready().is_some()
                },
            )
            .unwrap();
        }
    }
}

napplet_wasm::export!(Echo);
