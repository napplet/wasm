//! NAP-INTENT URI helpers, available with the `intent` feature.

use crate::{abi::submit, convention, record, Error, Value};
use bech32::{primitives::decode::CheckedHrpstring, Bech32};
use std::fmt::Write;

#[derive(Default)]
pub struct Options {
    pub payload: Option<Value>,
    pub handler: Option<String>,
    pub handler_hint: Option<HandlerHint>,
    pub behavior: Option<Behavior>,
}

#[derive(Default)]
pub struct Behavior {
    pub focus: Option<bool>,
    pub reuse: Option<bool>,
}

/// A recommendation. The shell still chooses a handler under user policy.
pub struct HandlerHint {
    pub address: String,
    pub relays: Option<Vec<String>>,
}

impl HandlerHint {
    fn into_value(self) -> Result<Value, Error> {
        let (key, name) = self
            .address
            .strip_prefix("35129:")
            .and_then(|s| s.split_once(':'))
            .ok_or(Error::Invalid)?;
        if name.is_empty()
            || key.len() != 64
            || !key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            return Err(Error::Invalid);
        }
        let mut fields = vec![("address".into(), self.address.into())];
        if let Some(relays) = self.relays {
            fields.push((
                "relays".into(),
                Value::Array(relays.into_iter().map(Value::Text).collect()),
            ));
        }
        Ok(Value::Map(fields))
    }

    // Decode the NIP-19 naddr TLV. The identifier stays opaque and case-sensitive.
    fn from_fragment(fragment: &str) -> Result<Self, Error> {
        let checked = CheckedHrpstring::new::<Bech32>(fragment).map_err(|_| Error::Invalid)?;
        if !fragment.starts_with("naddr1") || checked.hrp().as_str() != "naddr" {
            return Err(Error::Invalid);
        }
        checked
            .validate_segwit_padding()
            .map_err(|_| Error::Invalid)?;
        let bytes: Vec<_> = checked.byte_iter().collect();
        let mut rest = bytes.as_slice();
        let (mut identifier, mut author, mut kind) = (None, None, None);
        let mut relays = vec![];
        while !rest.is_empty() {
            let [tag, len, tail @ ..] = rest else {
                return Err(Error::Invalid);
            };
            let (data, next) = tail.split_at_checked(*len as usize).ok_or(Error::Invalid)?;
            rest = next;
            match *tag {
                0 if identifier.is_none() => {
                    identifier = Some(std::str::from_utf8(data).map_err(|_| Error::Invalid)?)
                }
                1 if data.is_ascii() => {
                    relays.push(String::from_utf8(data.to_vec()).map_err(|_| Error::Invalid)?)
                }
                2 if author.is_none() && data.len() == 32 => author = Some(data),
                3 if kind.is_none() && data.len() == 4 => {
                    kind = Some(u32::from_be_bytes(data.try_into().unwrap()))
                }
                0..=3 => return Err(Error::Invalid),
                _ => {} // Unknown TLV records are ignored.
            }
        }
        let mut address = format!("{}:", kind.ok_or(Error::Invalid)?);
        for b in author.ok_or(Error::Invalid)? {
            write!(&mut address, "{b:02x}").unwrap();
        }
        address.push(':');
        address.push_str(identifier.ok_or(Error::Invalid)?);
        Ok(Self {
            address,
            relays: (!relays.is_empty()).then_some(relays),
        })
    }
}

/// Produce the normalized `request` for `intent.invoke`.
pub fn normalize(uri: &str, options: Options) -> Result<Value, Error> {
    let (path, hint) = match uri.split_once('#') {
        Some(_) if options.handler_hint.is_some() => return Err(Error::Invalid),
        Some((path, fragment)) => (path, Some(HandlerHint::from_fragment(fragment)?)),
        None => (uri, options.handler_hint),
    };
    let normalized = convention::normalize(path, options.payload)?;
    let (archetype, action) = convention::segments(normalized.name)?;
    let mut fields = vec![
        ("archetype".into(), archetype.into()),
        ("action".into(), action.into()),
        ("convention".into(), normalized.name.into()),
    ];
    if let Some(payload) = normalized.payload {
        fields.push(("payload".into(), payload));
    }
    if let Some(handler) = options.handler {
        fields.push(("handler".into(), handler.into()));
    }
    if let Some(hint) = hint {
        fields.push(("handlerHint".into(), hint.into_value()?));
    }
    if let Some(behavior) = options.behavior {
        let mut flags = vec![];
        if let Some(focus) = behavior.focus {
            flags.push(("focus".into(), focus.into()));
        }
        if let Some(reuse) = behavior.reuse {
            flags.push(("reuse".into(), reuse.into()));
        }
        fields.push(("behavior".into(), Value::Map(flags)));
    }
    Ok(Value::Map(fields))
}

/// Submit a normalized invocation. Handle `intent.invoke.result` in the guest.
pub fn invoke(id: &str, uri: &str, options: Options) -> Result<(), Error> {
    submit(
        &record! { "type" => "intent.invoke", "id" => id, "request" => normalize(uri, options)? },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ValueExt;

    // Generated independently with nostr-tools/nip19.naddrEncode.
    const NADDR: &str = "naddr1qvzqqqyf8ypzqysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjqyghwumn8ghj7mmwv5hx27rpd4cxcegpz9mhxue69uhhgam09ejhsctdwpkx2qqwgdshxef62djkuumfw35hvegrwszlz";

    #[test]
    fn a_hint_is_separate_from_both_payload_and_handler() {
        let options = Options {
            behavior: Some(Behavior {
                focus: Some(false),
                reuse: None,
            }),
            handler: Some("choose".into()),
            ..Default::default()
        };
        let request = normalize(&format!("napplet:profile/open?p=a+b#{NADDR}"), options).unwrap();
        assert_eq!(request.text("archetype"), Some("profile"));
        assert_eq!(request.text("action"), Some("open"));
        assert_eq!(request.text("convention"), Some("napplet:profile/open"));
        assert_eq!(request.text("handler"), Some("choose"));
        assert_eq!(request.get("payload").unwrap().text("p"), Some("a+b"));
        assert_eq!(
            request.get("behavior").unwrap().boolean("focus"),
            Some(false)
        );
        let hint = request.get("handlerHint").unwrap();
        let address = format!("35129:{}:Case:Sensitive", "12".repeat(32));
        assert_eq!(hint.text("address"), Some(address.as_str()));
        assert_eq!(
            hint.get("relays"),
            Some(&Value::Array(vec![
                "wss://one.example".into(),
                "wss://two.example".into()
            ]))
        );

        let explicit = Options {
            payload: Some(Value::Null),
            ..Default::default()
        };
        let request = normalize(&format!("napplet:profile/open#{NADDR}"), explicit).unwrap();
        assert_eq!(request.get("payload"), Some(&Value::Null));
        assert!(request.get("handler").is_none());
    }

    #[test]
    fn malformed_or_ambiguous_hints_never_reach_the_transport() {
        let wrong_kind = "naddr1qvzqqqqqqypzqysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjqqzyxctnv5tst7z6";
        let empty_identifier =
            "naddr1qvzqqqyf8ypzqysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjqqqq3tsyyk";
        for fragment in [
            "",
            "nostr:naddr1",
            "naddr1",
            &NADDR[1..],
            &NADDR[..NADDR.len() - 1],
            wrong_kind,
            empty_identifier,
        ] {
            let uri = format!("napplet:note/open#{fragment}");
            assert_eq!(invoke("i1", &uri, Options::default()), Err(Error::Invalid));
        }
        let hint = HandlerHint {
            address: format!("35129:{}:hint", "ab".repeat(32)),
            relays: None,
        };
        let dual = Options {
            handler_hint: Some(hint),
            ..Default::default()
        };
        assert_eq!(
            invoke("i1", &format!("napplet:note/open#{NADDR}"), dual),
            Err(Error::Invalid)
        );
        let hint = HandlerHint {
            address: format!("35129:{}:hint", "AB".repeat(32)),
            relays: None,
        };
        let invalid = Options {
            handler_hint: Some(hint),
            ..Default::default()
        };
        assert_eq!(
            invoke("i1", "napplet:note/open", invalid),
            Err(Error::Invalid)
        );
    }

    #[test]
    fn only_a_complete_unambiguous_tlv_is_accepted() {
        let hrp = bech32::Hrp::parse("naddr").unwrap();
        let mut bytes = vec![0, 1, b'X', 3, 4, 0, 0, 0x89, 0x39, 2, 32];
        bytes.extend([0x12; 32]);
        let encode = |bytes: &[u8]| bech32::encode::<Bech32>(hrp, bytes).unwrap();
        bytes.extend([7, 1, 0]); // Unrecognized extensions are ignored.
        assert!(HandlerHint::from_fragment(&encode(&bytes)).is_ok());
        bytes.extend([0, 1]); // Truncated field.
        assert!(HandlerHint::from_fragment(&encode(&bytes)).is_err());
        bytes.push(b'X'); // Duplicate field.
        assert!(HandlerHint::from_fragment(&encode(&bytes)).is_err());
    }
}
