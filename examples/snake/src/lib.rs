//! All visuals and hit testing belong to the guest. The SDK provides the
//! lifecycle, envelope transport and portable drawing surface.
mod game;
mod paint;
mod scores;
mod shell;
mod view;

use game::{Cell, Game, Phase, DOWN, LEFT, RIGHT, UP};
use napplet_wasm::{has, present, request_frame, send, ui, Napplet, Value, ValueExt};
use scores::Run;
use serde_json::{json, Value as Json};
use shell::Shell;
use view::Layout;

#[derive(Default, PartialEq)]
enum Page {
    #[default]
    Game,
    Scores,
    Review,
}

struct Press {
    id: f64,
    x: f32,
    y: f32,
    control: Option<&'static str>,
}

#[derive(Default)]
struct App {
    game: Game,
    shell: Shell,
    page: Page,
    width: u32,
    height: u32,
    scale: f32,
    time: f64,
    epoch: f64,
    layout: Layout,
    hover: Option<&'static str>,
    pointer: Option<Press>,
    dirty: bool,
    semantics: Json,
}

napplet_wasm::export!(App);

// Carry the source and font licenses with the standalone binary.
#[cfg(target_arch = "wasm32")]
#[link_section = "license.MIT"]
#[used]
static MIT: [u8; include_bytes!("../LICENSE").len()] = *include_bytes!("../LICENSE");
#[cfg(target_arch = "wasm32")]
#[link_section = "license.OFL"]
#[used]
static OFL: [u8; include_bytes!("../font/OFL.txt").len()] = *include_bytes!("../font/OFL.txt");

impl Napplet for App {
    fn init(&mut self, boot: Value) {
        self.time = boot.number("time").unwrap_or(0.);
        self.epoch = boot.number("unixMs").unwrap_or(0.) - self.time;
        self.resize(&boot);
        self.shell.init(has);
        self.update(true);
    }

    fn message(&mut self, msg: Value) {
        // Coalesce bursts of asynchronous results into a single new frame.
        if msg.text("type") == Some("identity.changed") {
            self.pointer = None;
        }
        self.shell.receive(&msg);
        self.dirty = true;
        self.update(false);
    }

    fn input(&mut self, event: Value) {
        self.time = event.number("time").unwrap_or(self.time).max(self.time);
        let x = event.number("x").unwrap_or(0.) as f32;
        let y = event.number("y").unwrap_or(0.) as f32;
        let id = event.number("pointerId").unwrap_or(0.);
        match event.text("type") {
            Some("frame") => {
                let expired = self.shell.expired(self.time);
                let changed = self.game.advance(self.time);
                if changed && self.game.phase == Phase::Over {
                    self.shell.finish_run(self.run());
                    if self.game.score > 0 && self.shell.online {
                        self.page = Page::Review;
                    }
                }
                self.update(expired || changed || self.dirty);
                return;
            }
            Some("resize") => self.resize(&event),
            Some("keydown")
                if !["repeat", "altKey", "ctrlKey", "metaKey"]
                    .iter()
                    .any(|k| event.boolean(k) == Some(true)) =>
            {
                match event.text("key").unwrap_or("") {
                    "ArrowUp" | "W" | "w" => self.act("up"),
                    "ArrowDown" | "S" | "s" => self.act("down"),
                    "ArrowRight" | "D" | "d" => self.act("right"),
                    "ArrowLeft" | "A" | "a" => self.act("left"),
                    " " | "Enter" => self.act("play"),
                    "Escape" => self.act("close"),
                    _ => return,
                }
            }
            Some("action") => self.act(event.text("id").unwrap_or("")),
            Some("pointermove") => {
                let hit = self.layout.hit(x, y);
                if self.hover == hit {
                    return;
                }
                self.hover = hit;
            }
            Some("pointerdown") if event.number("button").unwrap_or(0.) == 0. => {
                let control = self.layout.hit(x, y);
                if control.is_some() || self.layout.board.contains(x, y) {
                    self.pointer = Some(Press { id, x, y, control });
                }
                return;
            }
            Some("pointerup") if self.pointer.as_ref().is_some_and(|p| p.id == id) => {
                let press = self.pointer.take().unwrap();
                // Permit cancelling an action by dragging off the control.
                if let Some(action) = press.control {
                    if self.layout.hit(x, y) == Some(action) {
                        self.act(action);
                    }
                } else if self.page == Page::Game {
                    let (dx, dy) = (x - press.x, y - press.y);
                    if self.game.phase != Phase::Playing {
                        self.act("play");
                    }
                    if dx.abs().max(dy.abs()) >= 8. * self.scale {
                        self.game.turn(if dx.abs() > dy.abs() {
                            Cell(dx.signum() as i16, 0)
                        } else {
                            Cell(0, dy.signum() as i16)
                        });
                    }
                }
            }
            Some("pointercancel" | "blur") => {
                self.pointer = None;
                self.hover = None;
            }
            _ => return,
        }
        self.update(true);
    }
}

impl App {
    fn resize(&mut self, event: &Value) {
        self.width = event.number("width").unwrap_or(1.).clamp(1., 4096.) as u32;
        self.height = event.number("height").unwrap_or(1.).clamp(1., 4096.) as u32;
        self.scale = event.number("scale").unwrap_or(1.).clamp(0.1, 8.) as f32;
        self.pointer = None;
        self.hover = None;
    }

    fn unix_ms(&self) -> u64 {
        (self.epoch + self.time) as u64
    }

    fn run(&self) -> Run {
        Run::from_game(&self.game, self.unix_ms())
    }

    fn act(&mut self, id: &str) {
        if self.layout.actions.iter().all(|a| a.id != id || a.disabled) {
            return;
        }
        match id {
            "play" => {
                if matches!(self.game.phase, Phase::Ready | Phase::Over) && !self.shell.publishing()
                {
                    self.shell.receipt = "";
                }
                self.game.toggle(self.time, self.unix_ms() as u32);
            }
            "up" | "right" | "left" | "down" => {
                if self.game.phase != Phase::Playing {
                    self.act("play");
                }
                self.game.turn(match id {
                    "up" => UP,
                    "right" => RIGHT,
                    "left" => LEFT,
                    _ => DOWN,
                });
            }
            "scores" => {
                if self.game.phase == Phase::Playing {
                    self.game.toggle(self.time, 0);
                }
                self.page = Page::Scores;
            }
            "review" => self.page = Page::Review,
            "refresh" => self.shell.refresh(),
            "publish" => self.shell.publish(self.run(), self.unix_ms()),
            "close" => self.page = Page::Game,
            _ => {}
        }
    }

    fn review_status(&self) -> &'static str {
        let shell = &self.shell;
        if !shell.receipt.is_empty() {
            shell.receipt
        } else if shell.publishing() {
            "Submitting..."
        } else if !shell.online {
            "Local only"
        } else if shell.user.is_empty() {
            "Sign in to share"
        } else if !shell.best_loaded() {
            if shell.volatile {
                "Local best unavailable"
            } else {
                "Checking local best"
            }
        } else if shell.syncing() {
            "Checking scores"
        } else if shell.can_publish(self.run()) {
            "Share publicly?"
        } else {
            "Best kept"
        }
    }

    fn update(&mut self, redraw: bool) {
        for request in self.shell.take_requests() {
            if send(&request).is_err() {
                self.shell.rejected(request["id"].as_str().unwrap_or(""));
            }
        }
        if self.game.phase == Phase::Playing || self.shell.waiting() || (self.dirty && !redraw) {
            let _ = request_frame();
        }
        if !redraw {
            return;
        }
        self.dirty = false;
        let (paint, layout) = view::draw(self);
        self.layout = layout;
        let _ = present(self.width, self.height, paint.image.data());
        let actions: Vec<_> = self
            .layout
            .actions
            .iter()
            .map(|a| json!({"id":a.id,"label":a.label,"disabled":a.disabled}))
            .collect();
        let label = match self.page {
            Page::Game => format!(
                "Snake. {:?}. Score {}. Best {}. Arrow keys or WASD to steer. Space to start or pause.",
                self.game.phase, self.game.score, self.shell.best.score.max(self.game.score)
            ),
            Page::Scores => {
                let mut text = format!("High scores. Local best {}.", self.shell.best.score);
                for row in self.shell.board.0.iter().take(8) {
                    text.push_str(&format!(" {} {} points. {}.", scores::short_key(&row.author),row.run.score,if row.live {"Nostr"} else {"Cached"}));
                }
                text
            }
            Page::Review => {
                let run = self.run();
                let user = if self.shell.user.is_empty() { "Signed out" } else { &self.shell.name };
                format!(
                    "Review score. {} points, {}, {} seconds. {}. {}",
                    run.score, run.fruit(), run.seconds, user, self.review_status()
                )
            }
        };
        let next = json!({"label":label,"cursor":if self.hover.is_some() {"pointer"} else {"default"},"actions":actions});
        if self.semantics != next && ui(&next).is_ok() {
            self.semantics = next;
        }
    }
}
