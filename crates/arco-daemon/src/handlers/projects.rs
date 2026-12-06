//! the daemon's requests about projects (`packages/core/src/daemon/handlers/projects.ts`).

use std::path::Path;

use arco_store::ProjectInfo;
use serde_json::{Value, json};

use super::{Answer, error, internal};
use crate::coordination::projects::{resolve, same_path, unique_name};
use crate::projects::{find_project, project_view};
use crate::{Daemon, js, now_ms, short_id};

/// every saved project, with its repositories.
pub(super) fn list(d: &Daemon) -> Answer {
    let all = d.store().list_projects().map_err(internal)?;
    let views: Vec<_> = all.into_iter().map(|p| project_view(d, p)).collect();
    super::json(views)
}

/// saves a folder as a project; the same folder again is the project it already is.
pub(super) fn add(d: &Daemon, params: &Value) -> Answer {
    if !js::truthy(params.get("path")) {
        return Err(error("missing_argument", "Which folder? Pass its path.".into(), None));
    }
    let dir = resolve(Path::new(&js::param(params, "path")));
    let dir_text = dir.to_string_lossy().into_owned();
    if !dir.is_dir() {
        return Err(error("not_found", format!("No folder at {dir_text}."), None));
    }
    let all = d.store().list_projects().map_err(internal)?;
    if let Some(same) = all.iter().find(|x| same_path(&x.path, &dir_text)) {
        return Ok(json!({ "project": project_view(d, same.clone()), "added": false }));
    }
    // a name only when one is given as text.
    let wanted = params.get("name").and_then(Value::as_str).map(|n| js::trim(n).to_string()).filter(|n| !n.is_empty());
    if let Some(w) = &wanted
        && all.iter().any(|x| x.name.to_lowercase() == w.to_lowercase())
    {
        return Err(error("name_taken", format!("A project is already called {w}."), Some("arco project ls")));
    }
    let mut id = short_id();
    while all.iter().any(|x| x.id == id) {
        id = short_id();
    }
    let name = wanted.unwrap_or_else(|| {
        let base = dir.file_name().map_or_else(|| dir_text.clone(), |n| n.to_string_lossy().into_owned());
        unique_name(&base, &all.iter().map(|x| x.name.clone()).collect::<Vec<_>>())
    });
    let project = ProjectInfo { id, name, path: dir_text, created_at: now_ms(), opened_at: None };
    d.store().insert_project(&project).map_err(internal)?;
    tracing::info!("project {} saved: {} {}", project.id, project.name, project.path);
    Ok(json!({ "project": project_view(d, project), "added": true }))
}

/// a new name, unique without case.
pub(super) fn rename(d: &Daemon, params: &Value) -> Answer {
    let project = find_project(d, &js::param(params, "id"))?;
    let name = js::trim(&js::param(params, "name")).to_string();
    if name.is_empty() {
        return Err(error("missing_argument", "What should it be called?".into(), None));
    }
    let all = d.store().list_projects().map_err(internal)?;
    if all.iter().any(|x| x.id != project.id && x.name.to_lowercase() == name.to_lowercase()) {
        return Err(error("name_taken", format!("A project is already called {name}."), Some("arco project ls")));
    }
    d.store().update_project(&project.id, Some(&name), None).map_err(internal)?;
    super::json(project_view(d, ProjectInfo { name, ..project }))
}

/// forgets a project; its folder and agents are untouched.
pub(super) fn remove(d: &Daemon, params: &Value) -> Answer {
    let project = find_project(d, &js::param(params, "id"))?;
    d.store().delete_project(&project.id).map_err(internal)?;
    d.repo_scans().remove(&project.path);
    Ok(json!({ "removed": project }))
}

/// opened in the dashboard: remembered, so the projects list starts with the recent ones.
pub(super) fn open(d: &Daemon, params: &Value) -> Answer {
    let project = find_project(d, &js::param(params, "id"))?;
    let opened_at = now_ms();
    d.store().update_project(&project.id, None, Some(opened_at)).map_err(internal)?;
    super::json(project_view(d, ProjectInfo { opened_at: Some(opened_at), ..project }))
}
