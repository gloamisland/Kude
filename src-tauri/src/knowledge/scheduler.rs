//! Preserve local read markers from earlier installations.
use super::*;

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
