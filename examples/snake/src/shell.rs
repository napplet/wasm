//! NAP operations for one instance. The shell still owns all storage, account
//! access, resource retrieval, relay routing, signing and publication.

use crate::paint::Theme;
use crate::scores::*;
use napplet_wasm::{Value, ValueExt};
use serde_json::{json, Value as Json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Task {
    Best,
    Cache,
    SaveBest,
    SaveCache,
    Theme,
    Identity,
    Profile,
    Avatar,
    Public,
    Personal,
    Publish,
}

struct Pending {
    id: String,
    operation: String,
    deadline: Option<f64>,
}

#[derive(Default)]
pub struct Shell {
    pub theme: Theme,
    pub best: Run,
    pub board: Ranking,
    pub user: String,
    pub name: String,
    pub photo: Option<image::RgbaImage>,
    pub online: bool,
    pub sync: &'static str,
    pub receipt: &'static str,
    pub volatile: bool,
    loaded: bool,
    use_avatars: bool,
    partial: bool,
    serial: u64,
    pending: BTreeMap<Task, Pending>,
    outgoing: Vec<Json>,
}

impl Shell {
    pub fn init(&mut self, has: impl Fn(&str) -> bool) {
        self.request(Task::Best, json!({"type":"storage.get", "key":BEST_KEY}));
        self.request(Task::Cache, json!({"type":"storage.get", "key":CACHE_KEY}));
        if has("theme") {
            self.request(Task::Theme, json!({"type":"theme.get"}));
        }
        if has("identity") {
            self.request(Task::Identity, json!({"type":"identity.getPublicKey"}));
        }
        self.online = has("outbox");
        self.use_avatars = has("resource");
        self.refresh();
    }

    pub fn waiting(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn best_loaded(&self) -> bool {
        self.loaded
    }

    pub fn publishing(&self) -> bool {
        self.pending.contains_key(&Task::Publish)
    }

    pub fn take_requests(&mut self) -> Vec<Json> {
        std::mem::take(&mut self.outgoing)
    }

    fn request(&mut self, task: Task, mut message: Json) {
        self.serial += 1;
        let id = format!("s{}", self.serial);
        message["id"] = json!(id);
        let operation = message["type"].as_str().unwrap().to_string();
        self.pending.insert(
            task,
            Pending {
                id,
                operation,
                deadline: None,
            },
        );
        self.outgoing.push(message);
    }

    pub fn expired(&mut self, now: f64) -> bool {
        let stale: Vec<_> = self
            .pending
            .iter_mut()
            .filter_map(|(task, pending)| {
                let deadline = pending.deadline.get_or_insert(now + 8000.0);
                (now >= *deadline).then_some(*task)
            })
            .collect();
        for &task in &stale {
            self.finish(task, None);
        }
        !stale.is_empty()
    }

    pub fn rejected(&mut self, id: &str) {
        if let Some(task) = self.task(id) {
            self.finish(task, None);
        }
    }

    fn task(&self, id: &str) -> Option<Task> {
        self.pending
            .iter()
            .find_map(|(&task, p)| (p.id == id).then_some(task))
    }

    pub fn receive(&mut self, msg: &Value) {
        match msg.text("type") {
            Some("theme.changed") => {
                self.pending.remove(&Task::Theme);
                self.theme.apply(msg);
            }
            Some("identity.changed") => {
                self.pending.remove(&Task::Identity);
                self.change_user(msg.text("pubkey").unwrap_or(""));
            }
            Some(kind) => {
                let Some(task) = msg.text("id").and_then(|id| self.task(id)) else {
                    return;
                };
                let expected = &self.pending[&task].operation;
                if kind.strip_suffix(".result") == Some(expected.as_str()) {
                    self.finish(task, Some(msg));
                } else if task == Task::Avatar && kind == "resource.bytes.error" {
                    self.finish(task, None);
                }
            }
            None => {}
        }
    }

    fn finish(&mut self, task: Task, result: Option<&Value>) {
        self.pending.remove(&task);
        let msg = result.unwrap_or(&Value::Null);
        let ok = result.is_some() && msg.get("error").is_none();
        let data = msg.text("value").unwrap_or("");
        match task {
            Task::Best => {
                // Only overwrite after a successful read of the previous record.
                let saved = match msg.get("value") {
                    Some(Value::Null) => Some(Run::default()),
                    Some(Value::Text(s)) if s.len() <= 4096 => serde_json::from_str::<Run>(s).ok(),
                    _ => None,
                };
                self.loaded = ok && saved.is_some();
                self.volatile = !self.loaded;
                let Some(saved) = saved.filter(|_| ok) else {
                    return;
                };
                if self.best.score == 0 || !self.best.matches_or_beats(saved) {
                    self.best = saved;
                } else {
                    self.write_best();
                }
            }
            Task::SaveBest => self.volatile = !ok,
            Task::Cache if ok && data.len() < 128 * 1024 => {
                if let Ok(rows) = serde_json::from_str::<Vec<Row>>(data) {
                    self.board.merge(rows, &self.user);
                }
            }
            Task::Theme if ok => self.theme.apply(msg),
            Task::Identity if ok => self.change_user(msg.text("pubkey").unwrap_or("")),
            Task::Profile if ok => {
                if let Some(profile) = msg.get("profile") {
                    let name = profile
                        .text("displayName")
                        .or_else(|| profile.text("name"))
                        .unwrap_or("")
                        .trim();
                    if !name.is_empty() {
                        self.name = name.chars().filter(|c| !c.is_control()).take(24).collect();
                    }
                    if let Some(url) = profile
                        .text("picture")
                        .filter(|url| self.use_avatars && avatar_url(url))
                    {
                        self.request(Task::Avatar, json!({"type":"resource.bytes","url":url}));
                    }
                }
            }
            Task::Avatar if ok => self.photo = avatar(msg),
            Task::Public | Task::Personal => {
                let rows = msg.get("events").and_then(Value::as_array);
                self.partial |= !ok || rows.is_none() || msg.boolean("incomplete") == Some(true);
                if let Some(rows) = rows.filter(|_| ok) {
                    let incoming = rows
                        .iter()
                        .take(100)
                        .filter_map(|row| Row::from_event(row.get("event")?));
                    self.board.merge(incoming, &self.user);
                }
                if !self.syncing() {
                    self.sync = if self.partial { "Partial" } else { "Nostr" };
                    if !self.board.0.is_empty() {
                        self.request(
                            Task::SaveCache,
                            json!({"type":"storage.set","key":CACHE_KEY,
                            "value":serde_json::to_string(&self.board.0).unwrap()}),
                        );
                    }
                }
            }
            Task::Publish => {
                self.receipt = if !ok || msg.boolean("ok") != Some(true) {
                    if result.is_none() {
                        "Unconfirmed"
                    } else {
                        "Not published"
                    }
                } else {
                    if let Some(mut row) = msg.get("event").and_then(Row::from_event) {
                        row.live = false;
                        self.board.merge([row], &self.user);
                    }
                    self.refresh();
                    "Published"
                };
            }
            _ => {}
        }
    }

    fn change_user(&mut self, key: &str) {
        // Retire requests from the old account, including an in-flight image.
        self.pending.remove(&Task::Profile);
        self.pending.remove(&Task::Personal);
        if let Some(avatar) = self.pending.remove(&Task::Avatar) {
            self.outgoing
                .push(json!({"type":"resource.cancel","id":avatar.id}));
        }
        self.photo = None;
        self.user = key.to_owned();
        if !is_hex(key) {
            self.user.clear();
            self.name.clear();
            return;
        }
        self.name = short_key(key);
        self.request(Task::Profile, json!({"type":"identity.getProfile"}));
        if self.online {
            self.request(Task::Personal, query(Some(key)));
        }
    }

    pub fn syncing(&self) -> bool {
        self.pending.contains_key(&Task::Public) || self.pending.contains_key(&Task::Personal)
    }

    pub fn refresh(&mut self) {
        self.partial = false;
        for row in &mut self.board.0 {
            row.live = false;
        }
        if self.online {
            self.request(Task::Public, query(None));
            if !self.user.is_empty() {
                self.request(Task::Personal, query(Some(&self.user)));
            }
        } else {
            self.sync = "Local";
        }
    }

    fn write_best(&mut self) {
        self.request(Task::SaveBest, json!({"type":"storage.set","key":BEST_KEY, "value":serde_json::to_string(&self.best).unwrap()}));
    }

    pub fn finish_run(&mut self, run: Run) {
        if run.score > 0 && run.matches_or_beats(self.best) {
            self.best = run;
            if self.loaded {
                self.write_best();
            }
        }
    }

    pub fn can_publish(&self, run: Run) -> bool {
        run.score > 0
            && self.online
            && !self.user.is_empty()
            && self.loaded
            && !self.syncing()
            && !self.publishing()
            && self.receipt.is_empty()
            && run.matches_or_beats(self.best)
            && self
                .board
                .0
                .iter()
                .filter(|row| row.author == self.user)
                .all(|row| run.matches_or_beats(row.run))
    }

    pub fn publish(&mut self, run: Run, unix_ms: u64) {
        if self.can_publish(run) {
            self.request(
                Task::Publish,
                json!({"type":"outbox.publish","event":run.template(unix_ms)}),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use napplet_wasm::record;

    #[test]
    fn only_exposed_operations_and_no_regression_on_a_late_read() {
        let mut shell = Shell::default();
        shell.init(|domain| domain == "storage");
        let requests = shell.take_requests();
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|m| m["type"] == "storage.get"));
        shell.finish_run(Run {
            score: 10,
            ..Run::default()
        });
        assert!(shell.take_requests().is_empty());
        shell
            .receive(&record! {"type"=>"storage.get.result","id"=>"s1","value"=>r#"{"score":90}"#});
        assert_eq!(shell.best.score, 90);
        assert!(shell.take_requests().is_empty());
        shell.finish_run(Run {
            score: 120,
            ..Run::default()
        });
        assert_eq!(shell.take_requests()[0]["type"], "storage.set");
    }

    #[test]
    fn denied_reads_do_not_allow_overwriting_an_unknown_record() {
        let mut shell = Shell::default();
        shell.init(|_| false);
        shell.take_requests();
        shell.receive(&record! {"type"=>"storage.get.result","id"=>"s1","error"=>"denied"});
        shell.finish_run(Run {
            score: 100,
            ..Run::default()
        });
        assert_eq!(shell.best.score, 100);
        assert!(shell.volatile);
        assert!(shell.take_requests().is_empty());
    }

    #[test]
    fn stale_results_cannot_switch_identity_and_publish_never_retries() {
        let mut shell = Shell::default();
        shell.init(|domain| domain != "theme");
        shell.take_requests();
        shell.receive(&record! {"type"=>"storage.get.result","id"=>"s1","value"=>Value::Null});
        shell.receive(&record! {"type"=>"identity.changed","pubkey"=>"a".repeat(64)});
        shell.receive(
            &record! {"type"=>"identity.getPublicKey.result","id"=>"s3","pubkey"=>"b".repeat(64)},
        );
        assert_eq!(shell.user, "a".repeat(64));
        shell.expired(0.0);
        shell.expired(9000.0);
        shell.take_requests();
        let run = Run {
            score: 10,
            seconds: 7,
            ..Run::default()
        };
        shell.publish(run, 123000);
        shell.publish(run, 123000);
        let sent = shell.take_requests();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["event"]["created_at"], 123);
        assert!(sent[0]["event"].get("sig").is_none());
        shell.expired(9000.0);
        shell.expired(18000.0);
        shell.publish(run, 123000);
        assert!(shell.take_requests().is_empty());
        assert_eq!(shell.receipt, "Unconfirmed");
    }
}
