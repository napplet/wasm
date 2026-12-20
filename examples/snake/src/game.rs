//! Snake Scoreboard's classic rules. Movement is clocked by the projection's
//! monotonic frame time, independent of render cadence and wall clock changes.

pub const SIDE: i16 = 24;
const STEP_MS: f64 = 112.0;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Cell(pub i16, pub i16);

pub const UP: Cell = Cell(0, -1);
pub const RIGHT: Cell = Cell(1, 0);
pub const DOWN: Cell = Cell(0, 1);
pub const LEFT: Cell = Cell(-1, 0);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Ready,
    Playing,
    Paused,
    Over,
}

pub struct Game {
    pub body: Vec<Cell>,
    pub food: Cell,
    pub heading: Cell,
    pub phase: Phase,
    pub score: u32,
    pub apples: u32,
    queued: Cell,
    elapsed: f64,
    tick: f64,
    last_time: f64,
    seed: u32,
}

impl Default for Game {
    fn default() -> Self {
        Self {
            body: vec![Cell(8, 12), Cell(7, 12), Cell(6, 12)],
            food: Cell(15, 12),
            heading: RIGHT,
            queued: RIGHT,
            phase: Phase::Ready,
            score: 0,
            apples: 0,
            elapsed: 0.0,
            tick: 0.0,
            last_time: 0.0,
            seed: 1,
        }
    }
}

impl Game {
    pub fn toggle(&mut self, now: f64, seed: u32) {
        self.last_time = now;
        match self.phase {
            Phase::Playing => self.phase = Phase::Paused,
            Phase::Paused => self.phase = Phase::Playing,
            Phase::Ready | Phase::Over => {
                *self = Self {
                    seed: seed.max(1),
                    last_time: now,
                    phase: Phase::Playing,
                    ..Self::default()
                };
                self.place_food();
            }
        }
    }

    pub fn seconds(&self) -> u32 {
        ((self.elapsed / 1000.0).round() as u32).max(1)
    }

    pub fn turn(&mut self, dir: Cell) {
        if self.phase == Phase::Playing && self.heading != Cell(-dir.0, -dir.1) {
            self.queued = dir;
        }
    }

    /// Return true only if a frame changed the board. A backgrounded tab
    /// should not race through a whole round on its first visible frame.
    pub fn advance(&mut self, now: f64) -> bool {
        if self.phase != Phase::Playing {
            return false;
        }
        let delta = (now - self.last_time).clamp(0.0, 2.0 * STEP_MS);
        self.last_time = now;
        self.elapsed += delta;
        self.tick += delta;
        let redraw = self.tick >= STEP_MS;
        while self.tick >= STEP_MS && self.phase == Phase::Playing {
            self.tick -= STEP_MS;
            self.step();
        }
        redraw
    }

    fn step(&mut self) {
        self.heading = self.queued;
        let Cell(x, y) = self.body[0];
        let head = Cell(x + self.heading.0, y + self.heading.1);
        let eating = head == self.food;
        // On an ordinary step the departing tail is already free.
        let occupied = self.body.len() - usize::from(!eating);
        if !(0..SIDE).contains(&head.0)
            || !(0..SIDE).contains(&head.1)
            || self.body[..occupied].contains(&head)
        {
            self.phase = Phase::Over;
            return;
        }

        self.body.insert(0, head);
        if eating {
            self.apples += 1;
            self.score += 10 + self.apples / 5 * 5;
            self.place_food();
        } else {
            self.body.pop();
        }
    }

    fn place_food(&mut self) {
        let mut free = [true; (SIDE * SIDE) as usize];
        for &Cell(x, y) in &self.body {
            free[(y * SIDE + x) as usize] = false;
        }
        let remaining = free.len() - self.body.len();
        if remaining == 0 {
            self.phase = Phase::Over;
            return;
        }
        // Gameplay randomness only. Seeded once per round for replay in tests.
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 17;
        self.seed ^= self.seed << 5;
        let chosen = self.seed as usize % remaining;
        let index = free
            .iter()
            .enumerate()
            .filter(|(_, open)| **open)
            .nth(chosen)
            .unwrap()
            .0 as i16;
        self.food = Cell(index % SIDE, index / SIDE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn original_clock_growth_and_fifth_apple_bonus() {
        let mut game = Game::default();
        game.toggle(0.0, 42);
        assert!(!game.advance(111.0));
        for n in 1..=5 {
            game.food = Cell(8 + n, 12);
            assert!(game.advance(f64::from(n) * STEP_MS));
        }
        assert_eq!((game.score, game.apples, game.body.len()), (55, 5, 8));
        assert!(!game.body.contains(&game.food));
    }

    #[test]
    fn turn_against_current_heading_is_ignored_and_tail_can_move() {
        let mut game = Game::default();
        game.toggle(0.0, 1);
        game.turn(UP);
        game.turn(LEFT);
        game.step();
        assert_eq!(game.body[0], Cell(8, 11));
        game.body = vec![Cell(1, 1), Cell(1, 2), Cell(2, 2), Cell(2, 1)];
        game.turn(RIGHT);
        game.step();
        assert_eq!(game.body[0], Cell(2, 1));
        assert_eq!(game.phase, Phase::Playing);
        game.body.push(Cell(3, 2));
        game.turn(DOWN);
        game.step();
        assert_eq!(game.phase, Phase::Over);
    }

    #[test]
    fn pause_preserves_round_and_collision_stops_the_clock() {
        let mut game = Game::default();
        game.toggle(0.0, 1);
        game.toggle(50.0, 1);
        assert!(!game.advance(2000.0));
        game.toggle(2000.0, 1);
        for n in 1..=16 {
            game.advance(2000.0 + STEP_MS * n as f64);
        }
        assert_eq!(game.phase, Phase::Over);
        assert_eq!(game.seconds(), 2);
        assert!(!game.advance(9999.0));
        assert_eq!(game.seconds(), 2);
        game.toggle(10000.0, 2);
        assert_eq!(game.body.len(), 3);
    }
}
