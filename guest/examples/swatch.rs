//! A standalone RGBA guest. Click, activate the accessible action or press
//! Enter to flip the swatch. The theme is optional.
use napplet_wasm::{has, record, request_frame, theme, ui, Napplet, Pixels, Value, ValueExt};

#[derive(Default)]
struct Swatch {
    color: Option<[u8; 4]>,
    flipped: bool,
}

impl Swatch {
    fn draw(&self) {
        let mut pixels = Pixels::new(96, 96);
        let mut ink = self.color.unwrap_or([124, 235, 186, 255]);
        let mut paper = [23, 24, 40, 255];
        if self.flipped {
            std::mem::swap(&mut ink, &mut paper);
        }
        pixels.clear(paper);
        pixels.circle(48, 48, 32, ink);
        pixels.circle(48, 48, 24, paper);
        pixels.circle(48, 48, 16, ink);
        pixels.present().unwrap();
    }
}

impl Napplet for Swatch {
    fn init(&mut self, _: Value) {
        ui(&record! {
            "label" => "Color swatch", "cursor" => "pointer",
            "actions" => vec![record! { "id" => "flip", "label" => "Invert colors" }]
        })
        .unwrap();
        if has("theme") {
            let _ = theme::get("colors");
        }
        self.draw();
    }

    fn message(&mut self, message: Value) {
        match message.text("type") {
            Some("theme.get.result")
                if message.text("id") == Some("colors") && self.color.is_none() => {}
            Some("theme.changed") => {}
            _ => return,
        }
        if let Some(hex) = message
            .get("theme")
            .and_then(|v| v.get("colors"))
            .and_then(|v| v.text("primary"))
            .and_then(|v| v.strip_prefix('#'))
            .filter(|v| v.len() == 6)
        {
            if let Ok(color) = u32::from_str_radix(hex, 16) {
                self.color = Some(((color << 8) | 255).to_be_bytes());
                self.draw();
            }
        }
    }

    fn input(&mut self, event: Value) {
        match event.text("type") {
            Some("frame" | "resize") => return self.draw(),
            Some("pointerdown") => {}
            Some("action") if event.text("id") == Some("flip") => {}
            Some("keydown") if event.text("key") == Some("Enter") => {}
            _ => return,
        }
        self.flipped = !self.flipped;
        request_frame().unwrap();
    }
}

napplet_wasm::export!(Swatch);
