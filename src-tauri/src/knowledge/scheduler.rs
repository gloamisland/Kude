//! Preserve old read markers when an installation first opens a second Git
//! source. Refresh configured mirrors at startup and then every five minutes.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

pub fn migrate_reads(home: &Path, project: &mut Value) -> Result<bool> {
    if !array(&project["agents"])
        .iter()
        .any(|a| a["reads"].is_object())
    {
        return Ok(false);
    }
    let status = call(home, project, "status", &json!({}))?;
    let id = string(&status["sourceId"]);
    if id.is_empty() {
        return Ok(false);
    }
    for agent in project["agents"].as_array_mut().ok_or(DB_ERROR)? {
        if !agent["reads"].is_object() {
            continue;
        }
        let previous = agent
            .as_object_mut()
            .ok_or(DB_ERROR)?
            .remove("reads")
            .ok_or(DB_ERROR)?;
        if agent["readsBySource"][id].is_null() {
            agent["readsBySource"][id] = previous;
        }
    }
    Ok(true)
}

pub fn busy(home: &Path) -> bool {
    let dir = home.join("knowledge");
    PROJECTS.lock().map_or(true, |projects| {
        projects.iter().any(|(path, slot)| {
            path.parent() == Some(dir.as_path())
                && slot.view.lock().map_or(true, |v| v.pending > v.scans)
        })
    })
}

#[derive(Default)]
pub struct Background {
    next: Option<Instant>,
    jobs: HashMap<String, thread::JoinHandle<()>>,
}
impl Background {
    pub fn tick(&mut self, home: &Path, projects: &HashMap<String, Value>) -> bool {
        let count = self.jobs.len();
        self.jobs.retain(|_, job| !job.is_finished());
        let changed = count != self.jobs.len();
        let now = Instant::now();
        if self.next.is_some_and(|next| next > now) {
            return changed;
        }
        self.next = Some(now + Duration::from_secs(300));
        for (id, project) in projects {
            if self.jobs.contains_key(id)
                || project["accessBlocked"] == true
                || project["connectionReplaced"] == true
            {
                continue;
            }
            let Ok(status) = call(home, project, "status", &json!({})) else {
                continue;
            };
            if status["configured"] != true || status["busy"] == true {
                continue;
            }
            let root = home.to_path_buf();
            let source = json!({"id":id});
            if let Ok(job) = thread::Builder::new()
                .name("knowledge-sync".into())
                .spawn(move || {
                    let _ = call(&root, &source, "gitSync", &json!({}));
                })
            {
                self.jobs.insert(id.clone(), job);
            }
        }
        changed
    }
}
