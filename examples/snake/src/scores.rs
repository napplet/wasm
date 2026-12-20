//! Application records and authenticated shell messages are separate. A
//! profile picture or score is still untrusted data after transport.

use crate::game::Game;
use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits, RgbaImage};
use napplet_wasm::{Value, ValueExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::io::Cursor;

pub const BEST_KEY: &str = "snake-best-v1";
pub const CACHE_KEY: &str = "snake-published-scores-v1";
const KIND: u32 = 30315;
const TAG: &str = "snake-scoreboard";

#[derive(Default, Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct Run {
    pub score: u32,
    pub apples: u32,
    pub seconds: u32,
    pub at: u64,
}

impl Run {
    pub fn from_game(game: &Game, unix_ms: u64) -> Self {
        Self {
            score: game.score,
            apples: game.apples,
            seconds: game.seconds(),
            at: unix_ms,
        }
    }

    pub fn fruit(self) -> String {
        format!(
            "{} apple{}",
            self.apples,
            if self.apples == 1 { "" } else { "s" }
        )
    }

    pub fn matches_or_beats(self, other: Self) -> bool {
        self.score > other.score
            || (self.score == other.score && (other.seconds == 0 || self.seconds <= other.seconds))
    }

    pub fn template(self, unix_ms: u64) -> Json {
        let summary = json!({
            "game": "snake", "score": self.score, "apples": self.apples,
            "duration": self.seconds, "board": "24x24", "mode": "classic"
        });
        json!({
            "kind": KIND, "created_at": unix_ms / 1000, "content": summary.to_string(),
            "tags": [
                ["d", TAG], ["title", "Snake Scoreboard"], ["score", self.score.to_string()],
                ["apples", self.apples.to_string()], ["duration", self.seconds.to_string()],
                ["mode", "classic"], ["board", "24x24"], ["client", TAG]
            ]
        })
    }
}

/// Keep the public and personal reads separate. Supplying an author hint on
/// the public query could incorrectly restrict its relay set.
pub fn query(author: Option<&str>) -> Json {
    let limit = if author.is_some() { 20 } else { 100 };
    let mut request = json!({
        "type":"outbox.query",
        "filters":[{"kinds":[KIND], "#d":[TAG], "limit":limit}],
        "options":{"limit":limit,"timeoutMs":5000}
    });
    if let Some(key) = author {
        request["filters"][0]["authors"] = json!([key]);
        request["options"]["authors"] = json!([key]);
    }
    request
}

pub fn is_hex(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub fn short_key(key: &str) -> String {
    if is_hex(key) {
        format!("{}..{}", &key[..6], &key[60..])
    } else {
        "Guest".into()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub author: String,
    pub created_at: u64,
    #[serde(flatten)]
    pub run: Run,
    #[serde(skip)]
    pub live: bool,
}

impl Row {
    pub fn from_event(event: &Value) -> Option<Self> {
        let tag = |name| {
            event.get("tags")?.as_array()?.iter().find_map(|tag| {
                let fields = tag.as_array()?;
                if fields.first()?.as_text()? == name {
                    fields.get(1)?.as_text()
                } else {
                    None
                }
            })
        };
        let author = event.text("pubkey")?;
        let id = event.text("id")?;
        if event.number("kind")? != f64::from(KIND)
            || tag("d")? != TAG
            || tag("mode")? != "classic"
            || tag("board")? != "24x24"
            || !is_hex(author)
            || !is_hex(id)
        {
            return None;
        }
        let created_at = event.number("created_at")?;
        if created_at < 0.0 || created_at.fract() != 0.0 {
            return None;
        }
        Some(Self {
            id: id.into(),
            author: author.into(),
            created_at: created_at as u64,
            run: Run {
                score: tag("score")?.parse().ok()?,
                apples: tag("apples").unwrap_or("0").parse().ok()?,
                seconds: tag("duration").unwrap_or("0").parse().ok()?,
                at: 0,
            },
            live: true,
        })
    }
}

#[derive(Default)]
pub struct Ranking(pub Vec<Row>);

impl Ranking {
    /// Rank by score, then shortest time, preferring confirmed rows on ties.
    /// Keep a signed-in player's personal best even outside the top twenty.
    pub fn merge(&mut self, rows: impl IntoIterator<Item = Row>, me: &str) {
        self.0.extend(
            rows.into_iter()
                .filter(|r| is_hex(&r.author) && is_hex(&r.id)),
        );
        self.0.sort_by(|a, b| {
            b.run
                .score
                .cmp(&a.run.score)
                .then(a.run.seconds.cmp(&b.run.seconds))
                .then(b.live.cmp(&a.live))
                .then(b.created_at.cmp(&a.created_at))
        });
        let mut seen = std::collections::BTreeSet::new();
        self.0
            .retain(|r| (seen.len() < 20 || r.author == me) && seen.insert(r.author.clone()));
    }
}

/// Restrict requests to HTTPS images without user information. The shell
/// applies its own URL, redirect, size and network policies before fetching.
pub fn avatar_url(url: &str) -> bool {
    if url.len() > 4096 || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Some(https) = url.strip_prefix("https://") else {
        return false;
    };
    let host = https.split(['/', '?', '#']).next().unwrap_or("");
    !host.is_empty() && !host.contains(['@', '\\'])
}

/// Accepted resource bytes are canonical base64. Only decode small raster
/// images and drop all unsupported media in favor of a local monogram.
pub fn avatar(msg: &Value) -> Option<RgbaImage> {
    let format = match msg.text("mime")? {
        "image/png" => ImageFormat::Png,
        "image/jpeg" => ImageFormat::Jpeg,
        _ => return None,
    };
    let encoded = msg.text("blob")?;
    if encoded.len() > 512 * 1024 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(8 * 1024 * 1024);
    reader.limits(limits);
    Some(reader.decode().ok()?.thumbnail(64, 64).to_rgba8())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(score: u32, seconds: u32) -> Value {
        let mut event = Run {
            score,
            seconds,
            ..Run::default()
        }
        .template(3000);
        event["pubkey"] = json!("f".repeat(64));
        event["id"] = json!("a".repeat(64));
        Value::serialized(&event).unwrap()
    }

    #[test]
    fn score_round_trips_and_a_cache_cannot_confirm_itself() {
        let row = Row::from_event(&event(50, 25)).unwrap();
        assert_eq!(
            (row.run.score, row.run.seconds, row.created_at),
            (50, 25, 3)
        );
        let cached: Row = serde_json::from_str(&serde_json::to_string(&row).unwrap()).unwrap();
        assert!(!cached.live);
        let mut rank = Ranking::default();
        rank.merge([cached, row], "");
        assert_eq!(rank.0.len(), 1);
        assert!(rank.0[0].live);
        rank.merge(
            [
                Row::from_event(&event(50, 24)).unwrap(),
                Row::from_event(&event(10, 5)).unwrap(),
            ],
            "",
        );
        assert_eq!(rank.0[0].run.seconds, 24);
    }

    #[test]
    fn privacy_and_validation() {
        assert!(avatar_url("https://example.test/portrait.png"));
        assert!(!avatar_url("https://a@example.test/portrait.png"));
        assert!(!avatar_url("https:///portrait.png"));
        assert!(!avatar_url("data:hello"));
        let public = query(None);
        assert!(public["options"].get("authors").is_none());
        let own = query(Some("abc"));
        assert_eq!(own["options"]["authors"], own["filters"][0]["authors"]);
        let mut malformed = Run::default().template(1234);
        malformed["pubkey"] = json!("not a key");
        malformed["id"] = json!("0".repeat(64));
        assert!(Row::from_event(&Value::serialized(&malformed).unwrap()).is_none());
        assert!(
            avatar(&Value::serialized(&json!({"mime":"image/png","blob":"////"})).unwrap())
                .is_none()
        );
    }
}
