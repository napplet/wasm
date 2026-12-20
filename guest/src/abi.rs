use crate::{pixels::byte_len, shell, Error, Napplet, Value, ValueExt};
use serde::Serialize;

const MAX_ITEM: usize = 8 * 1024 * 1024;

#[cfg(target_arch = "wasm32")]
mod host {
    #[link(wasm_import_module = "napplet_v1")]
    unsafe extern "C" {
        pub fn has(ptr: *const u8, len: usize) -> u32;
        pub fn send(ptr: *const u8, len: usize) -> u32;
        pub fn present(ptr: *const u8, width: u32, height: u32) -> u32;
        pub fn request_frame() -> u32;
        pub fn ui(ptr: *const u8, len: usize) -> u32;
    }
}

// Guest logic can run in ordinary Rust tests without a runtime.
#[cfg(not(target_arch = "wasm32"))]
mod host {
    pub unsafe fn has(_: *const u8, _: usize) -> u32 {
        0
    }
    pub unsafe fn send(_: *const u8, _: usize) -> u32 {
        1
    }
    pub unsafe fn present(_: *const u8, _: u32, _: u32) -> u32 {
        1
    }
    pub unsafe fn request_frame() -> u32 {
        1
    }
    pub unsafe fn ui(_: *const u8, _: usize) -> u32 {
        1
    }
}

fn status(code: u32) -> Result<(), Error> {
    match code {
        0 => Ok(()),
        1 => Err(Error::Unavailable),
        3 => Err(Error::OverBudget),
        _ => Err(Error::Invalid),
    }
}

/// Check this instance's exposure to a bare domain such as `theme`.
pub fn has(domain: &str) -> bool {
    // SAFETY: the string remains valid for the synchronous host call.
    unsafe { host::has(domain.as_ptr(), domain.len()) == 1 }
}

// Materialize unknown-length Serde maps and sequences so their CBOR headers
// always carry a definite length. Domain helpers already have a Value.
fn to_value(message: &(impl Serialize + ?Sized)) -> Result<Value, Error> {
    Value::serialized(message).map_err(|_| Error::Invalid)
}

pub(crate) fn encode(value: &Value) -> Result<Vec<u8>, Error> {
    let mut bytes = Vec::new();
    ciborium::into_writer(value, &mut bytes).map_err(|_| Error::Invalid)?;
    if bytes.len() > MAX_ITEM {
        return Err(Error::OverBudget);
    }
    Ok(bytes)
}

pub(crate) fn submit(message: &Value) -> Result<(), Error> {
    let bytes = encode(message)?;
    // SAFETY: the host synchronously copies the bytes before returning.
    status(unsafe { host::send(bytes.as_ptr(), bytes.len()) })
}

/// Submit one NAP envelope. Do not retry an accepted side effect on a timeout.
pub fn send(message: &(impl Serialize + ?Sized)) -> Result<(), Error> {
    submit(&to_value(message)?)
}

/// Replace accessibility actions, label, cursor and text input preferences.
pub fn ui(semantics: &(impl Serialize + ?Sized)) -> Result<(), Error> {
    let bytes = encode(&to_value(semantics)?)?;
    // SAFETY: the host synchronously copies the bytes before returning.
    status(unsafe { host::ui(bytes.as_ptr(), bytes.len()) })
}

/// Present a complete, tightly packed frame of straight-alpha sRGB RGBA8 pixels.
pub fn present(width: u32, height: u32, pixels: &[u8]) -> Result<(), Error> {
    if pixels.len() != byte_len(width, height)? {
        return Err(Error::Invalid);
    }
    // SAFETY: the validated length covers the entire frame. The host copies
    // it synchronously, so the caller may reuse the buffer upon return.
    status(unsafe { host::present(pixels.as_ptr(), width, height) })
}

/// Request a future `frame` input event. Multiple outstanding requests coalesce.
pub fn request_frame() -> Result<(), Error> {
    // SAFETY: the import has no arguments and the host never re-enters the guest.
    status(unsafe { host::request_frame() })
}

// The scratch buffer lives in guest memory. A nonempty buffer means the host
// owes one receive call. Clearing it preserves capacity for the next delivery.
#[derive(Default)]
pub struct Runtime<T> {
    scratch: Vec<u8>,
    app: Option<T>,
}

impl<T: Napplet> Runtime<T> {
    pub const fn new() -> Self {
        Self {
            scratch: Vec::new(),
            app: None,
        }
    }

    pub fn alloc(&mut self, len: u32) -> *mut u8 {
        assert!(self.scratch.is_empty() && (1..=MAX_ITEM).contains(&(len as usize)));
        self.scratch.resize(len as usize, 0);
        self.scratch.as_mut_ptr()
    }

    pub fn receive(&mut self, kind: u32, ptr: *mut u8, len: u32) {
        // Never reconstruct a slice from a pointer supplied by the host.
        assert!(!self.scratch.is_empty());
        assert_eq!(ptr, self.scratch.as_mut_ptr());
        assert_eq!(len as usize, self.scratch.len());
        let mut bytes = self.scratch.as_slice();
        let data: Value = ciborium::de::from_reader_with_recursion_limit(&mut bytes, 64)
            .expect("invalid delivery");
        assert!(bytes.is_empty() && data.is_map());
        self.scratch.clear();
        match (kind, self.app.as_mut()) {
            (0, None) => self.app.insert(T::default()).init(data),
            (1, Some(app)) => {
                if data.text("type") == Some("shell.init") && shell::retain(&data).is_none() {
                    return;
                }
                app.message(data);
            }
            (2, Some(app)) => app.input(data),
            _ => panic!("invalid delivery order or kind"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{f32_array, record, Pixels};
    use std::{cell::Cell, rc::Rc};

    #[derive(Default)]
    struct App {
        deliveries: Vec<String>,
    }

    impl Napplet for App {
        fn init(&mut self, boot: Value) {
            assert_eq!(boot.number("width"), Some(400.0));
            self.deliveries.push("init".into());
        }

        fn message(&mut self, value: Value) {
            if value.text("type") == Some("shell.init") {
                assert_eq!(shell::services(), ["search"]);
            }
            self.deliveries.push(value.text("type").unwrap().into());
        }

        fn input(&mut self, value: Value) {
            self.deliveries.push(value.text("type").unwrap().into());
        }
    }

    fn deliver(runtime: &mut Runtime<App>, kind: u32, value: Value) {
        let bytes = encode(&value).unwrap();
        let size = bytes.len() as u32;
        let ptr = runtime.alloc(size);
        runtime.scratch.copy_from_slice(&bytes);
        runtime.receive(kind, ptr, size);
    }

    #[test]
    fn retained_shell_environment_precedes_handlers_and_never_gates_other_calls() {
        let mut runtime = Runtime::new();
        deliver(&mut runtime, 0, record! { "width" => 400 });
        deliver(&mut runtime, 1, record! { "type" => "theme.changed" });
        deliver(&mut runtime, 2, record! { "type" => "resize" });
        assert!(shell::ready().is_none());
        assert!(shell::services().is_empty());

        let calls = Rc::new(Cell::new(0));
        let copy = calls.clone();
        let _subscription = shell::on_ready(move |env| {
            assert_eq!(env.capabilities.domains, ["theme", "shell"]);
            assert_eq!(shell::services(), ["search"]);
            copy.set(copy.get() + 1);
        });
        shell::on_ready(|_| panic!("cancelled handler ran")).close();
        for service in ["search", "replacement"] {
            deliver(
                &mut runtime,
                1,
                record! {
                    "type" => "shell.init",
                    "capabilities" => record! { "domains" => Value::Array(vec!["theme".into(), "shell".into()]) },
                    "services" => Value::Array(vec![service.into()])
                },
            );
        }
        let copy = calls.clone();
        shell::on_ready(move |env| {
            assert_eq!(env.services, ["search"]);
            copy.set(copy.get() + 1);
        });
        assert_eq!(calls.get(), 2);
        assert_eq!(
            runtime.app.unwrap().deliveries,
            ["init", "theme.changed", "resize", "shell.init"]
        );
    }

    #[test]
    fn invalid_order_ranges_and_extra_data_trap() {
        fn traps(f: impl FnOnce(&mut Runtime<App>)) {
            let run = || f(&mut Runtime::new());
            assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)).is_err());
        }
        traps(|r| {
            r.alloc(0);
        });
        traps(|r| {
            r.alloc(MAX_ITEM as u32 + 1);
        });
        traps(|r| {
            r.alloc(4);
            r.alloc(4);
        });
        traps(|r| {
            r.alloc(1);
            r.receive(0, std::ptr::null_mut(), 1);
        });
        traps(|r| {
            let ptr = r.alloc(1);
            r.receive(0, ptr, 2);
        });
        traps(|r| {
            let ptr = r.alloc(2);
            r.scratch.copy_from_slice(&[0xa0, 0xa0]);
            r.receive(0, ptr, 2);
        });
        traps(|r| deliver(r, 1, record! { "type" => "theme.changed" }));
        traps(|r| {
            deliver(r, 0, record! { "width" => 400 });
            deliver(r, 0, record! { "width" => 400 });
        });
    }

    #[test]
    fn round_trip_typed_array_bits_and_optional_fields() {
        let samples = [f32::from_bits(0x7fc0_0001), -0.0, 0.125];
        let value = record! { "array" => f32_array(&samples), "missing" => Value::Null };
        let bytes = encode(&to_value(&value).unwrap()).unwrap();
        let decoded: Value = ciborium::from_reader(&bytes[..]).unwrap();
        let actual = decoded.get("array").unwrap().as_f32_array().unwrap();
        assert_eq!(
            actual.iter().map(|x| x.to_bits()).collect::<Vec<_>>(),
            samples.map(f32::to_bits)
        );
        assert_eq!(decoded.get("missing"), Some(&Value::Null));
        assert_eq!(decoded.get("other"), None);
        assert!(Value::Tag(85, Box::new(Value::Bytes(vec![0])))
            .as_f32_array()
            .is_none());
    }

    #[test]
    fn statuses_and_dimensions_fail_closed() {
        assert_eq!(status(0), Ok(()));
        assert_eq!(status(1), Err(Error::Unavailable));
        assert_eq!(status(2), Err(Error::Invalid));
        assert_eq!(status(3), Err(Error::OverBudget));
        assert_eq!(status(4), Err(Error::Invalid));
        assert_eq!(present(1, 1, &[1, 2]), Err(Error::Invalid));
        assert_eq!(present(u32::MAX, 1, &[]), Err(Error::OverBudget));
        assert_eq!(present(4096, 1025, &[]), Err(Error::OverBudget));
        assert_eq!(present(0, 0, &[]), Err(Error::Invalid));
    }

    #[test]
    fn clipped_drawing_is_bounded_even_for_extreme_coordinates() {
        let mut pixels = Pixels::new(5, 5);
        let ink = [1, 2, 3, 4];
        pixels.rect(-2, -2, 3, 3, ink);
        assert_eq!(pixels.data[..4], ink);
        assert_eq!(pixels.data[4..], [0; 96]);
        pixels.line(i32::MIN, 2, i32::MAX, 2, ink);
        pixels.line(2, i32::MIN, 2, i32::MAX, ink);
        assert_eq!(
            pixels
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| **p == ink)
                .count(),
            10
        );
        pixels.clear([0; 4]);
        pixels.circle(2, 2, 1, ink);
        assert_eq!(
            pixels
                .data
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| **p == ink)
                .count(),
            5
        );
        pixels.circle(2, 2, u32::MAX, ink);
        assert!(pixels.data.as_chunks::<4>().0.iter().all(|p| p == &ink));
    }
}
