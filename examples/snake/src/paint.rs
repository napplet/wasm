//! An ordinary Rust renderer. The host only sees a complete opaque RGBA image.

use ab_glyph::{point, Font, FontRef, ScaleFont};
use napplet_wasm::{Value, ValueExt};
use tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Rect, Transform};

#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Ink(pub u8, pub u8, pub u8);

impl Ink {
    fn hex(input: &str) -> Option<Ink> {
        let hex = input.strip_prefix('#')?;
        if hex.len() != 6 || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let rgb = u32::from_str_radix(hex, 16).ok()?;
        Some(Ink((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8))
    }

    pub fn mix(self, other: Self, amount: f32) -> Self {
        let mix = |a: u8, b: u8| (a as f32 + (b as f32 - a as f32) * amount).round() as u8;
        Self(
            mix(self.0, other.0),
            mix(self.1, other.1),
            mix(self.2, other.2),
        )
    }

    pub fn contrast(self) -> Self {
        if 299 * self.0 as u32 + 587 * self.1 as u32 + 114 * self.2 as u32 > 145000 {
            Self(11, 24, 21)
        } else {
            Self(255, 255, 255)
        }
    }

    fn paint(self) -> Paint<'static> {
        let mut paint = Paint::default();
        paint.set_color_rgba8(self.0, self.1, self.2, 255);
        paint
    }
}

#[derive(Clone, Copy)]
pub struct Theme {
    pub bg: Ink,
    pub fg: Ink,
    pub accent: Ink,
}

impl Default for Theme {
    fn default() -> Self {
        Self {
            bg: Ink(16, 25, 23),
            fg: Ink(239, 248, 235),
            accent: Ink(176, 246, 104),
        }
    }
}

impl Theme {
    pub fn apply(&mut self, message: &Value) {
        let Some(colors) = message.get("theme").and_then(|t| t.get("colors")) else {
            return;
        };
        let read = |key| colors.text(key).and_then(Ink::hex);
        if let (Some(bg), Some(fg), Some(accent)) =
            (read("background"), read("text"), read("primary"))
        {
            *self = Self { bg, fg, accent };
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Area(pub f32, pub f32, pub f32, pub f32);

impl Area {
    pub fn contains(self, x: f32, y: f32) -> bool {
        x >= self.0 && x < self.0 + self.2 && y >= self.1 && y < self.1 + self.3
    }

    pub fn center(self) -> (f32, f32) {
        (self.0 + self.2 / 2., self.1 + self.3 / 2.)
    }
}

pub struct PaintBox {
    pub image: Pixmap,
    font: FontRef<'static>,
}

impl PaintBox {
    pub fn new(width: u32, height: u32, bg: Ink) -> Self {
        let mut image = Pixmap::new(width, height).unwrap();
        image.fill(tiny_skia::Color::from_rgba8(bg.0, bg.1, bg.2, 255));
        let font = FontRef::try_from_slice(include_bytes!("../font/SpaceMono-Bold.ttf")).unwrap();
        Self { image, font }
    }

    pub fn rect(&mut self, Area(x, y, w, h): Area, r: f32, ink: Ink) {
        let paint = ink.paint();
        if r < 0.5 {
            if let Some(rect) = Rect::from_xywh(x, y, w, h) {
                self.image
                    .fill_rect(rect, &paint, Transform::identity(), None);
            }
            return;
        }
        let r = r.min(w * 0.5).min(h * 0.5);
        let mut path = PathBuilder::new();
        path.move_to(x + r, y);
        path.line_to(x + w - r, y);
        path.quad_to(x + w, y, x + w, y + r);
        path.line_to(x + w, y + h - r);
        path.quad_to(x + w, y + h, x + w - r, y + h);
        path.line_to(x + r, y + h);
        path.quad_to(x, y + h, x, y + h - r);
        path.line_to(x, y + r);
        path.quad_to(x, y, x + r, y);
        self.fill(path, ink);
    }

    pub fn dot(&mut self, x: f32, y: f32, r: f32, ink: Ink) {
        let mut path = PathBuilder::new();
        path.push_circle(x, y, r);
        self.fill(path, ink);
    }

    pub fn polygon(&mut self, points: &[(f32, f32)], ink: Ink) {
        let mut path = PathBuilder::new();
        path.move_to(points[0].0, points[0].1);
        for &(x, y) in &points[1..] {
            path.line_to(x, y);
        }
        self.fill(path, ink);
    }

    fn fill(&mut self, mut path: PathBuilder, ink: Ink) {
        path.close();
        if let Some(path) = path.finish() {
            self.image.fill_path(
                &path,
                &ink.paint(),
                FillRule::Winding,
                Transform::identity(),
                None,
            );
        }
    }

    fn blend(&mut self, x: i32, y: i32, color: Ink, alpha: f32) {
        let stride = self.image.width() as i32;
        if x < 0 || y < 0 || x >= stride || y >= self.image.height() as i32 {
            return;
        }
        let p = &mut self.image.data_mut()[((y * stride + x) * 4) as usize..];
        let Ink(r, g, b) = Ink(p[0], p[1], p[2]).mix(color, alpha);
        p[..3].copy_from_slice(&[r, g, b]);
    }

    pub fn portrait(&mut self, img: &image::RgbaImage, x: f32, y: f32, r: f32) {
        let diameter = (2. * r).round() as u32;
        let size = img.width().min(img.height());
        for i in 0..diameter {
            for j in 0..diameter {
                let (dx, dy) = (i as f32 - r, j as f32 - r);
                if dx * dx + dy * dy > r * r {
                    continue;
                }
                let sx = (img.width() - size) / 2 + i * size / diameter;
                let sy = (img.height() - size) / 2 + j * size / diameter;
                let [red, green, blue, a] = img.get_pixel(sx, sy).0;
                self.blend(
                    (x + dx) as i32,
                    (y + dy) as i32,
                    Ink(red, green, blue),
                    a as f32 / 255.,
                );
            }
        }
    }

    /// Draw one center-aligned line. Keep user-supplied names inside the slot.
    pub fn text(&mut self, area: Area, text: &str, size: f32, ink: Ink) {
        let (x, y) = area.center();
        let face = self.font.clone();
        let font = face.as_scaled(size * 1.42);
        let advance = font.h_advance(font.glyph_id('M'));
        let max = (area.2 / advance) as usize;
        let n = text.chars().count().min(max);
        let mut pen = x - advance * n as f32 * 0.5;
        let baseline = (y + (font.ascent() + font.descent()) / 2.).round();
        for c in text.chars().take(n) {
            let mut glyph = font.scaled_glyph(c);
            glyph.position = point(pen.round(), baseline);
            if let Some(outlined) = face.outline_glyph(glyph) {
                let corner = outlined.px_bounds().min;
                outlined.draw(|i, j, alpha| {
                    self.blend(
                        corner.x as i32 + i as i32,
                        corner.y as i32 + j as i32,
                        ink,
                        alpha,
                    )
                });
            }
            pen += advance;
        }
    }
}
