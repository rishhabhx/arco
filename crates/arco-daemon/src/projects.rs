//! projects as the daemon shows them: their repositories, found and cached (`packages/core/src/daemon/projects.ts`).

use std::path::Path;
use std::time::{Duration, Instant};

use arco_protocol::ErrorBody;
use arco_store::ProjectInfo;
use serde::Serialize;

use crate::coordination::projects::{ProjectRepo, find_repos};
use crate::handlers::{error, internal};
use crate::{Daemon, js};

/// how long a project's repositories are taken as found.
const RESCAN_AFTER: Duration = Duration::from_secs(15);

/// the repositories found in a project's folder, and when.
pub(crate) struct RepoScan {
    at: Instant,
    repos: Vec<ProjectRepo>,
}

/// a project with whether its folder is still there and the repositories in it.
#[derive(Debug, Serialize)]
pub(crate) struct ProjectView {
    #[serde(flatten)]
    pub project: ProjectInfo,
    pub exists: bool,
    pub repos: Vec<ProjectRepo>,
}

/// a project as shown: its folder looked through again at most every 15 seconds.
pub(crate) fn project_view(d: &Daemon, p: ProjectInfo) -> ProjectView {
    let exists = Path::new(&p.path).exists();
    if !exists {
        return ProjectView { project: p, exists, repos: Vec::new() };
    }
    let mut scans = d.repo_scans();
    let repos = match scans.get(&p.path).filter(|s| s.at.elapsed() <= RESCAN_AFTER) {
        Some(scan) => scan.repos.clone(),
        None => {
            let repos = find_repos(Path::new(&p.path), 3, 3000);
            scans.insert(p.path.clone(), RepoScan { at: Instant::now(), repos: repos.clone() });
            repos
        }
    };
    ProjectView { project: p, exists, repos }
}

/// a project by id or name (names compare without case).
pub(crate) fn find_project(d: &Daemon, reference: &str) -> Result<ProjectInfo, ErrorBody> {
    let r = js::trim(reference);
    let all = d.store().list_projects().map_err(internal)?;
    let lower = r.to_lowercase();
    let found = all.iter().find(|x| x.id == r).or_else(|| all.iter().find(|x| x.name.to_lowercase() == lower));
    match found {
        Some(p) => Ok(p.clone()),
        None if r.is_empty() => {
            Err(error("not_found", "Which project? Pass its name or id.".into(), Some("arco project ls")))
        }
        None => Err(error("not_found", format!("No project {r}."), Some("arco project ls"))),
    }
}
