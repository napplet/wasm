use crate::{abi, inc::channel, Error, Value, ValueExt};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{btree_map::Entry, BTreeMap, VecDeque};
use std::rc::Rc;

/// A peer's opening or the result of a locally issued open request.
#[derive(Debug)]
pub enum Opening {
    Inbound(ChannelHandle),
    Outbound {
        id: String,
        result: Result<ChannelHandle, String>,
    },
}

/// Opt-in, pull-based delivery. Feed every envelope from [`crate::Napplet::message`]
/// to [`receive`](Self::receive) from the start, even before claiming a handle.
pub struct Inbox {
    live: BTreeMap<String, ChannelHandle>,
    openings: VecDeque<Opening>,
    max_events: usize,
    max_bytes: usize,
}

impl Default for Inbox {
    fn default() -> Self {
        Self::new(64, 1024 * 1024)
    }
}

impl Inbox {
    /// Set per-channel limits on pending event count and encoded CBOR bytes.
    pub fn new(max_events: usize, max_bytes: usize) -> Self {
        Self {
            live: BTreeMap::new(),
            openings: VecDeque::new(),
            max_events,
            max_bytes,
        }
    }

    /// Take one opening in delivery order. Keep the handle to read future events.
    pub fn next_opening(&mut self) -> Option<Opening> {
        self.openings.pop_front()
    }

    fn attach(&mut self, id: &str, peer: &str) -> Result<ChannelHandle, Error> {
        let Entry::Vacant(slot) = self.live.entry(id.into()) else {
            return Err(Error::Invalid);
        };
        let handle = ChannelHandle(Rc::new(State {
            id: id.into(),
            peer: peer.into(),
            ..State::default()
        }));
        slot.insert(handle.clone());
        Ok(handle)
    }

    /// Returns false for unrelated envelopes, including channel list snapshots.
    /// On local overflow, requests a close and reports [`Error::OverBudget`] or
    /// the synchronous close failure. The original envelope stays with the caller.
    pub fn receive(&mut self, message: &Value) -> Result<bool, Error> {
        let text = |field| message.text(field).ok_or(Error::Invalid);
        match message.text("type") {
            Some("inc.channel.opened") => {
                let handle = self.attach(text("channelId")?, text("peer")?)?;
                self.openings.push_back(Opening::Inbound(handle));
            }
            Some("inc.channel.open.result") => {
                let id = text("id")?.to_owned();
                let result = if message.get("error").is_some() {
                    Err(text("error")?.to_owned())
                } else {
                    Ok(self.attach(text("channelId")?, text("peer")?)?)
                };
                self.openings.push_back(Opening::Outbound { id, result });
            }
            Some("inc.channel.event") => {
                let handle = self.live.get(text("channelId")?).ok_or(Error::Invalid)?;
                if text("sender")? != handle.peer() {
                    return Err(Error::Invalid);
                }
                handle.enqueue(message, self.max_events, self.max_bytes, channel::close)?;
            }
            Some("inc.channel.closed") => {
                if message.get("reason").is_some() {
                    text("reason")?;
                }
                let handle = self.live.remove(text("channelId")?).ok_or(Error::Invalid)?;
                handle
                    .0
                    .closed
                    .set(message.clone())
                    .map_err(|_| Error::Invalid)?;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}

#[derive(Debug, Default)]
struct State {
    id: String,
    peer: String,
    events: RefCell<VecDeque<Box<[u8]>>>,
    bytes: Cell<usize>,
    limited: Cell<bool>,
    closing: Cell<bool>,
    closed: OnceCell<Value>,
}

/// Both the inbox and the app can hold the same handle. Clones share a single
/// event queue and a persistent terminal record.
#[derive(Debug, Clone)]
pub struct ChannelHandle(Rc<State>);

impl ChannelHandle {
    /// Runtime-assigned opaque channel identifier.
    pub fn id(&self) -> &str {
        &self.0.id
    }

    /// Runtime-attested opaque endpoint identifier.
    pub fn peer(&self) -> &str {
        &self.0.peer
    }

    /// Take the oldest pending event, including its sender and optional payload.
    pub fn next_message(&self) -> Option<Value> {
        let state = &self.0;
        let bytes = state.events.borrow_mut().pop_front()?;
        state.bytes.set(state.bytes.get() - bytes.len());
        // Only values encoded by enqueue enter this private queue.
        Some(ciborium::from_reader(&bytes[..]).expect("inbox encoded this value"))
    }

    /// Read the runtime's terminal envelope repeatedly, including after a late claim.
    pub fn closed(&self) -> Option<&Value> {
        self.0.closed.get()
    }

    /// Local delivery failure, distinct from the runtime's optional close reason.
    pub fn limit_reason(&self) -> Option<&'static str> {
        self.0
            .limited
            .get()
            .then_some("channel inbox limit exceeded")
    }

    /// Submit a payload while this channel is open.
    pub fn emit(&self, payload: impl Into<Value>) -> Result<(), Error> {
        if self.0.closing.get() || self.0.limited.get() || self.closed().is_some() {
            return Err(Error::Unavailable);
        }
        channel::emit(self.id(), payload)
    }

    /// Request closure once. Retry only after synchronous rejection.
    pub fn close(&self) -> Result<(), Error> {
        self.close_with(channel::close)
    }

    fn close_with(&self, request: impl FnOnce(&str) -> Result<(), Error>) -> Result<(), Error> {
        if !self.0.closing.get() && self.closed().is_none() {
            request(self.id())?;
            self.0.closing.set(true);
        }
        Ok(())
    }

    fn enqueue(
        &self,
        event: &Value,
        max_events: usize,
        max_bytes: usize,
        close: impl FnOnce(&str) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let state = &self.0;
        if !state.limited.get() && state.events.borrow().len() < max_events {
            match abi::encode(event) {
                Ok(bytes) if bytes.len() <= max_bytes - state.bytes.get() => {
                    state.bytes.set(state.bytes.get() + bytes.len());
                    state
                        .events
                        .borrow_mut()
                        .push_back(bytes.into_boxed_slice());
                    return Ok(());
                }
                Ok(_) | Err(Error::OverBudget) => {}
                Err(error) => return Err(error),
            }
        }
        state.limited.set(true);
        self.close_with(close)?;
        Err(Error::OverBudget)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{f32_array, record};

    fn opened(id: &str) -> Value {
        record! { "type" => "inc.channel.opened", "channelId" => id, "peer" => "Peer/β#1" }
    }

    fn event(id: &str) -> Value {
        record! { "type" => "inc.channel.event", "channelId" => id, "sender" => "Peer/β#1" }
    }

    fn inbound(inbox: &mut Inbox) -> ChannelHandle {
        let Some(Opening::Inbound(handle)) = inbox.next_opening() else {
            panic!()
        };
        handle
    }

    #[test]
    fn late_claim_keeps_openings_events_and_terminal_in_order() {
        let mut inbox = Inbox::default();
        let id = "opaque:9/CH";
        let mut null = event(id);
        null.as_map_mut()
            .unwrap()
            .push(("payload".into(), Value::Null));
        let closed = record! { "type" => "inc.channel.closed", "channelId" => id, "reason" => "peer destroyed" };
        for message in [
            opened(id),
            event(id),
            opened("second"),
            null.clone(),
            closed.clone(),
        ] {
            assert_eq!(inbox.receive(&message), Ok(true));
        }
        let first = inbound(&mut inbox);
        assert_eq!((first.id(), first.peer()), (id, "Peer/β#1"));
        assert_eq!(inbound(&mut inbox).id(), "second");
        assert!(inbox.next_opening().is_none());
        assert_eq!(first.closed(), Some(&closed));
        assert_eq!(first.next_message(), Some(event(id)));
        assert_eq!(first.next_message(), Some(null));
        assert_eq!(first.next_message(), None);
        assert_eq!(first.closed(), Some(&closed));
        assert_eq!(first.close(), Ok(()));
        assert_eq!(inbox.receive(&event(id)), Err(Error::Invalid));
    }

    #[test]
    fn correlated_success_attaches_and_failure_never_attaches() {
        let mut inbox = Inbox::default();
        let reject = record! { "type" => "inc.channel.open.result", "id" => "x", "error" => "denied", "channelId" => "bad", "peer" => "Peer/β#1" };
        let success = record! { "type" => "inc.channel.open.result", "id" => "y", "channelId" => "ok", "peer" => "Peer/β#1" };
        inbox.receive(&reject).unwrap();
        inbox.receive(&success).unwrap();
        assert_eq!(inbox.receive(&event("bad")), Err(Error::Invalid));
        assert_eq!(inbox.receive(&opened("ok")), Err(Error::Invalid));
        let Some(Opening::Outbound {
            id,
            result: Err(error),
        }) = inbox.next_opening()
        else {
            panic!()
        };
        assert_eq!((id.as_str(), error.as_str()), ("x", "denied"));
        let Some(Opening::Outbound {
            id,
            result: Ok(handle),
        }) = inbox.next_opening()
        else {
            panic!()
        };
        assert_eq!((id.as_str(), handle.id()), ("y", "ok"));
        let mut tagged = event("ok");
        tagged
            .as_map_mut()
            .unwrap()
            .push(("payload".into(), f32_array(&[-0.0])));
        inbox.receive(&tagged).unwrap();
        let closed = record! { "type" => "inc.channel.closed", "channelId" => "ok" };
        inbox.receive(&closed).unwrap();
        assert_eq!(handle.next_message(), Some(tagged));
        assert_eq!(handle.closed(), Some(&closed));
    }

    #[test]
    fn overflow_closes_only_one_channel_and_preserves_pending_data() {
        let bytes = abi::encode(&event("a")).unwrap().len();
        for (limit, budget) in [(1, usize::MAX), (2, bytes)] {
            let mut inbox = Inbox::new(limit, budget);
            for item in [opened("a"), opened("b"), event("a")] {
                inbox.receive(&item).unwrap();
            }
            let a = inbound(&mut inbox);
            assert_eq!(a.next_message(), Some(event("a")));
            inbox.receive(&event("a")).unwrap();
            assert_eq!(
                a.enqueue(&event("a"), limit, budget, |id| {
                    assert_eq!(id, "a");
                    Ok(())
                }),
                Err(Error::OverBudget)
            );
            assert_eq!(inbox.receive(&event("a")), Err(Error::OverBudget));
            assert_eq!(a.limit_reason(), Some("channel inbox limit exceeded"));
            assert!(a.closed().is_none());
            assert_eq!(a.next_message(), Some(event("a")));
            assert!(a.next_message().is_none());
            inbox.receive(&event("b")).unwrap();
            assert_eq!(inbound(&mut inbox).next_message(), Some(event("b")));
            let closed = record! { "type" => "inc.channel.closed", "channelId" => "a", "reason" => "closed" };
            inbox.receive(&closed).unwrap();
            assert_eq!(a.closed(), Some(&closed));
            assert!(a.limit_reason().is_some());
        }
    }

    #[test]
    fn snapshots_and_invalid_deliveries_cannot_create_or_replace_handles() {
        let mut inbox = Inbox::new(0, 0);
        let snapshot = record! { "type" => "inc.channel.list.result", "channels" => Value::Array(vec![opened("a")]) };
        assert_eq!(inbox.receive(&snapshot), Ok(false));
        assert_eq!(inbox.receive(&event("a")), Err(Error::Invalid));
        assert_eq!(
            inbox.receive(&record! { "type" => "inc.channel.open.result", "id" => "1" }),
            Err(Error::Invalid)
        );
        assert!(inbox.next_opening().is_none());
        inbox.receive(&opened("a")).unwrap();
        let wrong =
            record! { "type" => "inc.channel.event", "channelId" => "a", "sender" => "other" };
        assert_eq!(inbox.receive(&wrong), Err(Error::Invalid));
        // Native host stubs reject close. The application sees that failure.
        assert_eq!(inbox.receive(&event("a")), Err(Error::Unavailable));
        let handle = inbound(&mut inbox);
        assert!(handle.limit_reason().is_some());
        assert!(handle.closed().is_none());
        assert_eq!(handle.close_with(|_| Ok(())), Ok(()));
        assert_eq!(handle.close_with(|_| panic!("duplicate close")), Ok(()));
    }
}
