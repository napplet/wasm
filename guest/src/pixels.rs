use crate::{present, Error};

pub(crate) fn byte_len(width: u32, height: u32) -> Result<usize, Error> {
    if width == 0 || height == 0 {
        return Err(Error::Invalid);
    }
    if width > 4096 || height > 4096 || width * height > 4_194_304 {
        return Err(Error::OverBudget);
    }
    Ok((width * height * 4) as usize)
}

/// Optional drawing buffer. Primitives clip at the edges and replace RGBA pixels.
#[derive(Clone, Debug)]
pub struct Pixels {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl Pixels {
    /// Allocate transparent pixels. Use [`Self::try_new`] for untrusted sizes.
    pub fn new(width: u32, height: u32) -> Self {
        Self::try_new(width, height).expect("invalid frame dimensions")
    }

    pub fn try_new(width: u32, height: u32) -> Result<Self, Error> {
        Ok(Self {
            width,
            height,
            data: vec![0; byte_len(width, height)?],
        })
    }

    pub fn present(&self) -> Result<(), Error> {
        present(self.width, self.height, &self.data)
    }

    pub fn clear(&mut self, color: [u8; 4]) {
        self.data.as_chunks_mut::<4>().0.fill(color);
    }

    pub fn pixel(&mut self, x: i32, y: i32, color: [u8; 4]) {
        if (x as u32) < self.width && (y as u32) < self.height {
            let at = ((y as u32 * self.width + x as u32) * 4) as usize;
            self.data[at..at + 4].copy_from_slice(&color);
        }
    }

    pub fn rect(&mut self, x: i32, y: i32, width: u32, height: u32, color: [u8; 4]) {
        let x1 = x.saturating_add_unsigned(width).min(self.width as i32);
        let y1 = y.saturating_add_unsigned(height).min(self.height as i32);
        for row in y.max(0)..y1 {
            for col in x.max(0)..x1 {
                self.pixel(col, row, color);
            }
        }
    }

    pub fn line(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, color: [u8; 4]) {
        // Iterate the visible part of the dominant axis even for far-off endpoints.
        let steep = x0.abs_diff(x1) < y0.abs_diff(y1);
        let (a, b, c, d, limit) = if steep {
            (y0, y1, x0, x1, self.height)
        } else {
            (x0, x1, y0, y1, self.width)
        };
        if a == b {
            self.pixel(x0, y0, color);
            return;
        }
        let slope = (d as f64 - c as f64) / (b as f64 - a as f64);
        for u in a.min(b).max(0)..=a.max(b).min(limit as i32 - 1) {
            let v = (c as f64 + (u as f64 - a as f64) * slope).round() as i32;
            if steep {
                self.pixel(v, u, color);
            } else {
                self.pixel(u, v, color);
            }
        }
    }

    /// Fill a disc including its boundary.
    pub fn circle(&mut self, cx: i32, cy: i32, radius: u32, color: [u8; 4]) {
        let y0 = cy.saturating_sub_unsigned(radius).max(0);
        let y1 = cy
            .saturating_add_unsigned(radius)
            .min(self.height as i32 - 1);
        for y in y0..=y1 {
            let dy = u64::from(cy.abs_diff(y));
            let dx = (u64::from(radius).pow(2) - dy.pow(2)).isqrt() as u32;
            let x0 = cx.saturating_sub_unsigned(dx).max(0);
            let x1 = cx.saturating_add_unsigned(dx).min(self.width as i32 - 1);
            for x in x0..=x1 {
                self.pixel(x, y, color);
            }
        }
    }

    /// Draw 8×8 ASCII glyphs. Enable the `font` feature to use this helper.
    #[cfg(feature = "font")]
    pub fn text(&mut self, x: i32, y: i32, text: &str, scale: u32, color: [u8; 4]) {
        use font8x8::{UnicodeFonts, BASIC_FONTS};
        let mut left = x;
        let mut top = y;
        for ch in text.chars() {
            if ch == '\n' {
                left = x;
                top = top.saturating_add_unsigned(scale.saturating_mul(8));
                continue;
            }
            let glyph = BASIC_FONTS
                .get(ch)
                .unwrap_or_else(|| BASIC_FONTS.get('?').unwrap());
            for (row, bits) in glyph.into_iter().enumerate() {
                for col in 0..8 {
                    if bits & (1 << col) != 0 {
                        self.rect(
                            left.saturating_add_unsigned(scale.saturating_mul(col)),
                            top.saturating_add_unsigned(scale.saturating_mul(row as u32)),
                            scale,
                            scale,
                            color,
                        );
                    }
                }
            }
            left = left.saturating_add_unsigned(scale.saturating_mul(8));
        }
    }
}
