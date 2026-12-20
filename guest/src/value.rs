pub use ciborium::Value;

/// Build a CBOR record using text keys and values convertible to [`Value`].
///
/// ```
/// use napplet_wasm::{record, Value, ValueExt};
/// let request = record! { "type" => "storage.get", "id" => "q1", "key" => "best" };
/// assert_eq!(request.text("key"), Some("best"));
/// assert_eq!(request.get("value"), None);
/// ```
#[macro_export]
macro_rules! record {
    ($($key:expr => $value:expr),* $(,)?) => {
        $crate::Value::Map(::std::vec![$((
            $crate::Value::Text(::std::string::String::from($key)),
            ::std::convert::Into::<$crate::Value>::into($value),
        )),*])
    };
}

/// Convenience accessors for the projection's CBOR value model.
pub trait ValueExt {
    /// A missing key yields `None`, an explicit null yields `Some(&Value::Null)`.
    fn get(&self, name: &str) -> Option<&Value>;
    fn text(&self, name: &str) -> Option<&str>;
    fn number(&self, name: &str) -> Option<f64>;
    fn boolean(&self, name: &str) -> Option<bool>;
    /// Decode an RFC 8746 little-endian Float32Array, preserving all sample bits.
    fn as_f32_array(&self) -> Option<Vec<f32>>;
}

impl ValueExt for Value {
    fn get(&self, name: &str) -> Option<&Value> {
        self.as_map()?
            .iter()
            .find_map(|(key, value)| (key.as_text() == Some(name)).then_some(value))
    }

    fn text(&self, name: &str) -> Option<&str> {
        self.get(name)?.as_text()
    }

    fn number(&self, name: &str) -> Option<f64> {
        match self.get(name)? {
            Value::Float(value) => Some(*value),
            Value::Integer(value) => Some(i128::from(*value) as f64),
            _ => None,
        }
    }

    fn boolean(&self, name: &str) -> Option<bool> {
        self.get(name)?.as_bool()
    }

    fn as_f32_array(&self) -> Option<Vec<f32>> {
        let Value::Tag(85, data) = self else {
            return None;
        };
        let bytes = data.as_bytes()?;
        let (words, tail) = bytes.as_chunks::<4>();
        tail.is_empty()
            .then(|| words.iter().copied().map(f32::from_le_bytes).collect())
    }
}

/// Encode an RFC 8746 little-endian Float32Array. Untagged [`Value::Bytes`]
/// represents an ArrayBuffer.
pub fn f32_array(samples: &[f32]) -> Value {
    let bytes = samples.iter().flat_map(|x| x.to_le_bytes()).collect();
    Value::Tag(85, Box::new(Value::Bytes(bytes)))
}
