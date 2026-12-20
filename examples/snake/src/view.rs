use crate::game::{Cell, Phase, RIGHT, SIDE};
use crate::paint::{Area, Ink, PaintBox};
use crate::scores::short_key;
use crate::{App, Page};

pub struct Action {
    pub id: &'static str,
    pub label: &'static str,
    pub disabled: bool,
    area: Area,
}

#[derive(Default)]
pub struct Layout {
    pub board: Area,
    pub actions: Vec<Action>,
}

impl Layout {
    pub fn hit(&self, x: f32, y: f32) -> Option<&'static str> {
        self.actions
            .iter()
            .find(|a| !a.disabled && a.area.contains(x, y))
            .map(|a| a.id)
    }
}

struct View<'a> {
    app: &'a App,
    paint: PaintBox,
    layout: Layout,
    unit: f32,
    bg: Ink,
    muted: Ink,
    line: Ink,
    ink: Ink,
    primary: Ink,
}

const FRUIT: Ink = Ink(255, 104, 78);

pub fn draw(app: &App) -> (PaintBox, Layout) {
    let (w, h) = (app.width as f32, app.height as f32);
    let palette = app.shell.theme;
    let (bg, fg) = (palette.bg, palette.fg);
    let u = (w.min(h) / 560.).clamp(app.scale * 0.82, app.scale * 1.8);
    let mut view = View {
        app,
        paint: PaintBox::new(app.width, app.height, bg),
        layout: Layout::default(),
        unit: u,
        bg,
        muted: bg.mix(fg, 0.7),
        line: bg.mix(fg, 0.15),
        ink: fg,
        primary: palette.accent,
    };
    if w >= 130. * u && h >= 110. * u {
        if app.page == Page::Game {
            let pad = (w.min(h) * 0.033).min(16. * u);
            let panel = if w > h * 1.08 {
                let side = (h - pad * 2.).min(w - pad * 4. - (232. * u).min(w * 0.36));
                view.layout.board = Area(pad, (h - side) / 2., side, side);
                Area(side + pad * 3., pad, w - side - pad * 4., h - pad * 2.)
            } else {
                let side = (w - pad * 2.).min(h - pad * 3. - (188. * u).min(h * 0.32));
                view.layout.board = Area((w - side) / 2., pad, side, side);
                Area(pad, side + pad * 2., w - pad * 2., h - side - pad * 3.)
            };
            view.board();
            if panel.2 > 535. * u && panel.3 > 310. * u {
                let Area(x, y, w, h) = panel;
                view.controls(Area(x, y, w * 0.49, h));
                view.paint.rect(Area(x + w * 0.51, y, 1., h), 0., view.line);
                view.standings(Area(x + w * 0.53, y, w * 0.47, h));
            } else {
                view.controls(panel);
            }
        } else {
            view.details(Area(0., 0., w, h));
        }
    } else {
        view.paint
            .text(Area(0., 0., w, h), "Enlarge to play", 11. * u, fg);
    }
    (view.paint, view.layout)
}

impl View<'_> {
    fn apple(&mut self, x: f32, y: f32, size: f32) {
        for d in [-1., 1.] {
            self.paint
                .dot(x + d * size * 0.13, y + size * 0.08, size * 0.31, FRUIT);
        }
        self.paint.polygon(
            &[
                (x, y - size * 0.24),
                (x + size * 0.12, y - size * 0.49),
                (x + size * 0.33, y - size * 0.5),
                (x + size * 0.18, y - size * 0.29),
            ],
            self.primary,
        );
        self.paint.dot(
            x - size * 0.17,
            y - size * 0.03,
            size * 0.075,
            Ink(255, 227, 181),
        );
    }

    fn board(&mut self) {
        let Area(x, y, w, h) = self.layout.board;
        let size = w / SIDE as f32;
        let game = &self.app.game;
        let ready = game.phase == Phase::Ready;
        let base = self.bg.mix(self.ink, 0.035);
        self.paint.rect(self.layout.board, size * 0.4, base);
        // Faint grid with a brighter registration mark every fourth cell.
        for i in 1..SIDE {
            let offset = (size * i as f32).round();
            let shade = base.mix(self.ink, if i % 4 == 0 { 0.09 } else { 0.047 });
            self.paint.rect(Area(x + offset, y, 1., h), 0., shade);
            self.paint.rect(Area(x, y + offset, w, 1.), 0., shade);
        }
        for i in 1..6 {
            for j in 1..6 {
                self.paint.dot(
                    x + size * 4. * i as f32,
                    y + size * 4. * j as f32,
                    size * 0.057,
                    base.mix(self.ink, 0.22),
                );
            }
        }
        for (i, j) in [(0., 0.), (1., 0.), (0., 1.), (1., 1.)] {
            let c = self.bg.mix(self.primary, 0.65);
            self.paint
                .rect(Area(x + i * (w - size), y + j * (h - 2.), size, 2.), 0., c);
            self.paint
                .rect(Area(x + i * (w - 2.), y + j * (h - size), 2., size), 0., c);
        }

        // A resting snake illustrates the turn geometry. Actual play always
        // starts with three cells at the classic starting point.
        let preview = [
            Cell(15, 8),
            Cell(14, 8),
            Cell(13, 8),
            Cell(12, 8),
            Cell(11, 8),
            Cell(10, 8),
            Cell(9, 8),
            Cell(8, 8),
            Cell(8, 9),
            Cell(8, 10),
            Cell(8, 11),
            Cell(9, 11),
            Cell(10, 11),
            Cell(11, 11),
            Cell(12, 11),
            Cell(13, 11),
            Cell(14, 11),
            Cell(14, 12),
            Cell(14, 13),
            Cell(14, 14),
            Cell(13, 14),
            Cell(12, 14),
            Cell(11, 14),
            Cell(10, 14),
            Cell(9, 14),
            Cell(8, 14),
            Cell(7, 14),
            Cell(6, 14),
            Cell(5, 14),
        ];
        let (body, food, heading) = if ready {
            (preview.as_slice(), Cell(18, 8), RIGHT)
        } else {
            (game.body.as_slice(), game.food, game.heading)
        };
        let center =
            |Cell(col, row)| (x + (col as f32 + 0.5) * size, y + (row as f32 + 0.5) * size);
        let (ax, ay) = center(food);
        self.apple(ax, ay, size);
        for (i, &segment) in body.iter().enumerate().rev() {
            let (cx, cy) = center(segment);
            let t = i as f32 / body.len() as f32;
            let ink = self.primary.mix(base, t * 0.55);
            let radius = size * (0.49 - 0.1 * t);
            self.paint.rect(
                Area(cx - radius, cy - radius, radius * 2., radius * 2.),
                size * 0.22,
                ink,
            );
            if i == 0 {
                let (dx, dy) = (heading.0 as f32, heading.1 as f32);
                for d in [-1., 1.] {
                    self.paint.dot(
                        cx + size * (0.15 * dx + d * 0.21 * dy),
                        cy + size * (0.15 * dy + d * 0.21 * dx),
                        (size * 0.09).max(0.65),
                        ink.contrast(),
                    );
                }
            }
        }

        let hint = match game.phase {
            Phase::Ready => "Tap to play",
            Phase::Over => "Game over",
            Phase::Paused => "Paused",
            Phase::Playing => return,
        };
        let ribbon = Area(x + w * 0.17, y + h * 0.735, w * 0.66, size * 2.35);
        if !ready {
            self.paint.rect(ribbon, size * 0.44, self.bg);
        }
        self.paint.text(
            ribbon,
            hint,
            (size * 0.92).clamp(11. * self.unit, 22. * self.unit),
            self.ink,
        );
    }

    fn button(
        &mut self,
        area: Area,
        id: &'static str,
        label: &'static str,
        strong: bool,
        disabled: bool,
    ) {
        let u = self.unit;
        let hovered = self.app.hover == Some(id);
        let mut fill = if strong {
            self.primary
        } else {
            self.bg.mix(self.ink, 0.095)
        };
        if hovered {
            fill = fill.mix(self.ink, 0.16)
        }
        let text = if disabled {
            fill = self.bg.mix(self.ink, 0.045);
            self.muted
        } else if strong {
            fill.contrast()
        } else {
            self.ink
        };
        self.paint.rect(area, area.3.min(42. * u) * 0.18, fill);
        let dir = match id {
            "up" => Some((0., -1.)),
            "down" => Some((0., 1.)),
            "left" => Some((-1., 0.)),
            "right" => Some((1., 0.)),
            _ => None,
        };
        if let Some((dx, dy)) = dir {
            let (x, y) = area.center();
            let r = area.2.min(area.3) * 0.22;
            let points = [
                (1., 0.),
                (0., 1.),
                (-0.3, 0.7),
                (0.14, 0.22),
                (-1., 0.22),
                (-1., -0.22),
                (0.14, -0.22),
                (-0.3, -0.7),
                (0., -1.),
            ];
            let poly = points.map(|(a, b)| (x + (a * dx - b * dy) * r, y + (a * dy + b * dx) * r));
            self.paint.polygon(&poly, text);
        } else {
            let size = (15. * u)
                .min(area.3 * 0.46)
                .min(area.2 * 1.35 / label.len() as f32);
            self.paint.text(area, label, size, text);
        }
        self.layout.actions.push(Action {
            id,
            label,
            area,
            disabled,
        });
    }

    fn controls(&mut self, Area(x, y, w, h): Area) {
        let u = self.unit;
        let game = &self.app.game;
        let shell = &self.app.shell;
        let start = match game.phase {
            Phase::Ready => "Start",
            Phase::Playing => "Pause",
            Phase::Paused => "Resume",
            Phase::Over => "Retry",
        };
        let review = game.phase == Phase::Over && game.score > 0 && shell.online;
        let secondary = if review {
            ("review", "Review")
        } else {
            ("scores", "Scores")
        };
        let narrow = w < 160. * u;
        let tall = h > 350. * u && !narrow;
        let wide = w > h * 1.7 && !tall && !narrow;
        let gap = (7. * u).min(h * 0.03);
        let control_w = if wide { w * 0.55 } else { w };
        let digits = if narrow {
            (h * 0.14).min(29. * u)
        } else if tall {
            (control_w * 0.175).min(54. * u)
        } else {
            (control_w * 0.13).min(h * 0.18).min(28. * u)
        };
        let small = (14. * u).min(digits * 0.65).max(12. * u);
        let stat_h = if tall {
            h * 0.22
        } else if narrow {
            h * 0.53
        } else {
            h * 0.37
        };
        for (i, (name, n)) in [
            ("SCORE", game.score),
            ("BEST", shell.best.score.max(game.score)),
        ]
        .into_iter()
        .enumerate()
        {
            let (sx, sy, sw, sh) = if narrow {
                (x, y + i as f32 * stat_h * 0.5, control_w, stat_h * 0.5)
            } else {
                (x + control_w * 0.5 * i as f32, y, control_w * 0.5, stat_h)
            };
            self.paint
                .text(Area(sx, sy, sw, sh * 0.34), name, small, self.muted);
            let value = format!("{:03}", n);
            self.paint.text(
                Area(sx, sy + sh * 0.29, sw, sh * 0.69),
                &value,
                digits.min(sw * 1.42 / value.len() as f32),
                if i == 0 { self.primary } else { self.ink },
            );
        }
        if !narrow {
            self.paint.rect(
                Area(x + control_w * 0.5, y + stat_h * 0.15, 1., stat_h * 0.7),
                0.,
                self.line,
            );
        }
        let mut top = y + stat_h;
        if tall {
            let strip = h * 0.084;
            let mid = top + strip * 0.5;
            self.apple(x + w * 0.25 - 17. * u, mid, 17. * u);
            self.paint.text(
                Area(x + w * 0.14 + 12. * u, top, w * 0.22, strip),
                &format!("{:02}", game.apples),
                15. * u,
                self.ink,
            );
            let seconds = if game.phase == Phase::Ready {
                0
            } else {
                game.seconds()
            };
            self.paint.text(
                Area(x + w * 0.51, top, w * 0.46, strip),
                &format!("{:02}:{:02}", seconds / 60, seconds % 60),
                15. * u,
                self.ink,
            );
            top += strip + gap;
        }
        let button_h = if tall {
            (h * 0.092).min(60. * u)
        } else {
            (h * 0.22).min(40. * u)
        };
        let busy = shell.publishing();
        if narrow {
            self.button(Area(x, top, w, button_h), "play", start, true, busy);
            self.button(
                Area(x, top + button_h + gap, w, button_h),
                secondary.0,
                secondary.1,
                false,
                false,
            );
            // The compact layout uses swipe input. Keep all directions
            // available to keyboard and assistive technology users.
            for (id, label) in [
                ("up", "Move up"),
                ("left", "Move left"),
                ("down", "Move down"),
                ("right", "Move right"),
            ] {
                self.layout.actions.push(Action {
                    id,
                    label,
                    area: Area::default(),
                    disabled: busy,
                });
            }
            return;
        }
        let bw = (control_w - gap) * 0.5;
        self.button(Area(x, top, bw, button_h), "play", start, true, busy);
        self.button(
            Area(x + bw + gap, top, bw, button_h),
            secondary.0,
            secondary.1,
            false,
            false,
        );
        top += button_h + gap;
        let (px, py, pw, ph) = if wide {
            (x + control_w + gap, y, w - control_w - gap, h)
        } else if tall {
            (x, top + h * 0.03, w, h * 0.23)
        } else {
            (x, top, w, y + h - top)
        };
        let key_h = ((ph - gap) * 0.5).min(58. * u);
        let key_w = ((pw - gap * 2.) / 3.).min(key_h * 1.6);
        let start_x = px + (pw - key_w * 3. - gap * 2.) / 2.;
        let start_y = py + (ph - key_h * 2. - gap) / 2.;
        for (id, label, i, j) in [
            ("up", "Move up", 1., 0.),
            ("left", "Move left", 0., 1.),
            ("down", "Move down", 1., 1.),
            ("right", "Move right", 2., 1.),
        ] {
            self.button(
                Area(
                    start_x + i * (key_w + gap),
                    start_y + j * (key_h + gap),
                    key_w,
                    key_h,
                ),
                id,
                label,
                false,
                busy,
            );
        }
        if tall {
            let baseline = py + ph;
            self.paint.text(
                Area(x, baseline, w, h * 0.08),
                "Arrows / WASD / Swipe",
                12. * u,
                self.muted,
            );
            self.paint
                .rect(Area(x, baseline + h * 0.10, w, 1.), 0., self.line);
            let label = if shell.volatile {
                "Session only"
            } else if shell.syncing() {
                "Syncing..."
            } else if shell.user.is_empty() {
                "Local player"
            } else {
                shell.name.as_str()
            };
            self.player(
                Area(x, baseline + h * 0.12, w, y + h - baseline - h * 0.12),
                label,
            );
        }
    }

    fn player(&mut self, Area(x, y, w, h): Area, name: &str) {
        let r = (17. * self.unit).min(w * 0.1).min(h * 0.33);
        let room = w.min(self.unit * (name.chars().count() as f32 * 11. + 55.));
        let x = x + (w - room) * 0.5;
        let w = room;
        let (cx, cy) = (x + r + 2., y + h * 0.5);
        let shell = &self.app.shell;
        if let Some(photo) = &shell.photo {
            self.paint.portrait(photo, cx, cy, r);
        } else {
            self.paint.dot(cx, cy, r, self.line);
            let initial = name
                .chars()
                .next()
                .unwrap_or('?')
                .to_ascii_uppercase()
                .to_string();
            self.paint.text(
                Area(x + 2., cy - r, r * 2., r * 2.),
                &initial,
                r,
                self.primary,
            );
        }
        self.paint.text(
            Area(x + r * 2.5, y, w - r * 2.5, h),
            name,
            (14. * self.unit).min(h * 0.42),
            self.ink,
        );
    }

    fn details(&mut self, Area(_, _, w, h): Area) {
        let u = self.unit;
        let shell = &self.app.shell;
        let margin = w.min(h) * 0.055;
        let inset = w - margin * 2.;
        let row_h = (h * 0.13).min(48. * u);
        let footer = h - margin - row_h;
        let bw = (inset - 8. * u) * 0.5;
        let review = self.app.page == Page::Review;
        let title = if review {
            "Review score"
        } else {
            "High scores"
        };
        self.paint.text(
            Area(margin, margin, inset, row_h),
            title,
            (25. * u).min(row_h * 0.62),
            self.ink,
        );
        let available = shell.online && (!review || !shell.user.is_empty());
        self.button(
            Area(margin, footer, if available { bw } else { inset }, row_h),
            "close",
            "Back",
            !available,
            false,
        );
        let button = Area(margin + bw + 8. * u, footer, bw, row_h);
        let top = margin + row_h;
        let height = footer - top;
        if review {
            let run = self.app.run();
            let name = if shell.user.is_empty() {
                "Signed out"
            } else {
                &shell.name
            };
            self.player(
                Area(margin + inset * 0.1, top, inset * 0.8, height * 0.26),
                name,
            );
            self.paint.text(
                Area(margin, top + height * 0.25, inset, height * 0.27),
                &format!("{} pts", run.score),
                (35. * u).min(height * 0.19),
                self.primary,
            );
            self.paint.text(
                Area(margin, top + height * 0.51, inset, height * 0.20),
                &format!("{} / {}s", run.fruit(), run.seconds),
                (16. * u).min(height * 0.14),
                self.muted,
            );
            let status = self.app.review_status();
            self.paint.text(
                Area(margin, top + height * 0.7, inset, height * 0.25),
                status,
                (16. * u).min(height * 0.14),
                self.ink,
            );
            if available {
                self.button(button, "publish", "Publish", true, !shell.can_publish(run));
            }
        } else {
            if available {
                self.button(button, "refresh", "Refresh", true, shell.syncing());
            }
            self.standings(Area(margin, top, inset, height));
        }
    }

    fn standings(&mut self, Area(x, y, w, h): Area) {
        let shell = &self.app.shell;
        let u = self.unit;
        let sync = if shell.syncing() {
            "Syncing..."
        } else if shell.volatile {
            "Session only"
        } else {
            shell.sync
        };
        let row = (h * 0.15).min(48. * u);
        let mut line = |index: usize, text: &str, color: Ink| {
            let size = (16. * u).min(row * 0.6).min(w * 1.38 / text.len() as f32);
            self.paint
                .text(Area(x, y + index as f32 * row, w, row), text, size, color);
        };
        line(
            0,
            &format!("{} / Best {}", sync, shell.best.score),
            self.primary,
        );
        if shell.board.0.is_empty() {
            if shell.best.score > 0 {
                line(
                    1,
                    &format!("{} / {}s", shell.best.fruit(), shell.best.seconds),
                    self.ink,
                );
            } else {
                line(
                    1,
                    if shell.online {
                        "No scores yet"
                    } else {
                        "No local best yet"
                    },
                    self.ink,
                );
            }
            if h > 5. * row {
                line(3, "Classic / 24 x 24", self.muted);
                line(4, "10 points per apple", self.ink);
                line(5, "+5 every fifth apple", self.ink);
            }
            return;
        }
        let slots = ((h / row) as usize).saturating_sub(1).min(8);
        for (i, entry) in shell.board.0.iter().take(slots).enumerate() {
            let source = if entry.live { "Nostr" } else { "Cached" };
            line(
                i + 1,
                &format!(
                    "{}  {}  {}",
                    short_key(&entry.author),
                    entry.run.score,
                    source
                ),
                self.ink,
            );
        }
    }
}
