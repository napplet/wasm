//! Shared URI transposition for INC topic emission and intent invocation.

use crate::{Error, Value};
use std::collections::BTreeMap;

pub struct Convention<'a> {
    pub name: &'a str,
    pub payload: Option<Value>,
}

fn decode(text: &str) -> Result<String, Error> {
    let mut bytes = text.bytes();
    let mut decoded = Vec::with_capacity(text.len());
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    while let Some(b) = bytes.next() {
        decoded.push(if b == b'%' {
            let hi = bytes.next().and_then(digit).ok_or(Error::Invalid)?;
            let lo = bytes.next().and_then(digit).ok_or(Error::Invalid)?;
            hi << 4 | lo
        } else {
            // A plus sign is a literal character in a convention URI.
            b
        });
    }
    String::from_utf8(decoded).map_err(|_| Error::Invalid)
}

/// Normalize a fragment-free convention URI. The path is never decoded,
/// rewritten or case-folded for routing.
pub fn normalize(uri: &str, payload: Option<Value>) -> Result<Convention<'_>, Error> {
    if uri.contains('#') {
        return Err(Error::Invalid);
    }
    let (name, query) = uri
        .split_once('?')
        .map_or((uri, None), |(key, q)| (key, Some(q)));
    let (role, action) = segments(name)?;
    // Validate escapes without changing the identity.
    if role.contains('%') || action.contains('%') {
        decode(name)?;
    }
    let Some(query) = query else {
        return Ok(Convention { name, payload });
    };
    if payload.is_some() {
        return Err(Error::Invalid);
    }
    let mut fields = BTreeMap::new();
    if !query.is_empty() {
        for pair in query.split('&') {
            let (key, value) = pair.split_once('=').ok_or(Error::Invalid)?;
            if fields.insert(decode(key)?, decode(value)?).is_some() {
                return Err(Error::Invalid);
            }
        }
    }
    let pairs = fields
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();
    Ok(Convention {
        name,
        payload: Some(Value::Map(pairs)),
    })
}

pub(crate) fn segments(name: &str) -> Result<(&str, &str), Error> {
    let (role, action) = name
        .strip_prefix("napplet:")
        .and_then(|path| path.split_once('/'))
        .ok_or(Error::Invalid)?;
    if role.is_empty() || action.is_empty() || action.contains('/') {
        return Err(Error::Invalid);
    }
    Ok((role, action))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{inc, ValueExt};

    #[test]
    fn exact_path_and_text_query() {
        let c = normalize(
            "napplet:Profile/o%70en?a=1+b%20c&b=%26%3D%2B&c=false&d=%F0%9F%8C%B1",
            None,
        )
        .unwrap();
        assert_eq!(c.name, "napplet:Profile/o%70en");
        let p = c.payload.unwrap();
        assert_eq!(p.text("a"), Some("1+b c"));
        assert_eq!(p.text("b"), Some("&=+"));
        assert_eq!(p.text("c"), Some("false"));
        assert_eq!(p.text("d"), Some("🌱"));
        assert_eq!(
            normalize("napplet:note/open", Some(Value::Null))
                .unwrap()
                .payload,
            Some(Value::Null)
        );
        assert!(normalize("napplet:note/open", None)
            .unwrap()
            .payload
            .is_none());
    }

    #[test]
    fn malformed_conventions_fail_before_emission() {
        for topic in [
            "napplet:/open",
            "napplet:profile/open/x",
            "napplet:note/op%en",
            "napplet:profile/open?foo",
            "napplet:profile/open?p=1&%70=2",
            "napplet:profile/open?q=%ff",
            "napplet:profile/open?q=%",
            "napplet:profile/open#naddr1",
            "napplet:profile/open?a=b#hint",
        ] {
            assert_eq!(inc::emit(topic, None), Err(Error::Invalid), "{topic}");
        }
        assert_eq!(
            inc::emit("napplet:profile/open?k=v", Some(Value::Null)),
            Err(Error::Invalid)
        );
        assert_eq!(
            inc::emit("ordinary?opaque#topic", None),
            Err(Error::Unavailable)
        );
    }
}
