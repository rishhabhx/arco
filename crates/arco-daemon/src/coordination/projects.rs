//! projects: folders the user works in, saved under a name (`packages/core/src/coordination/projects.ts`). a
//! project is one git repository or a parent folder holding several (a product with its backend, frontend and
//! admin repos, each with its own history). its repositories are found by looking through the folder.

use std::cmp::Ordering;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use crate::js;

/// folders that hold dependencies or build output, never a project's own repositories.
const SKIP: [&str; 10] = [
    "node_modules",
    "vendor",
    "target",
    "dist",
    "build",
    "out",
    "__pycache__",
    "bower_components",
    "Pods",
    "DerivedData",
];

/// a git repository inside a project (the project folder itself counts when it is one).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectRepo {
    /// its folder.
    pub path: String,
    /// its folder from the project's: "." for the project folder itself.
    pub rel: String,
    /// the branch checked out; none when HEAD is detached or can't be read.
    pub branch: Option<String>,
}

/// `p` made absolute against the daemon's folder, with `.` and `..` worked out by name and no trailing
/// separator, as node's `path.resolve` makes it.
pub fn resolve(p: &Path) -> PathBuf {
    let absolute = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let mut out = PathBuf::new();
    for part in absolute.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// a path for comparing: resolved, without trailing separators, and without case where the file system
/// ignores it (Windows and macOS default volumes).
fn norm(p: &str) -> String {
    let resolved = resolve(Path::new(p)).to_string_lossy().into_owned();
    let trimmed = resolved.trim_end_matches(['\\', '/']).to_string();
    if cfg!(target_os = "linux") { trimmed } else { trimmed.to_lowercase() }
}

/// whether two paths name the same folder.
pub fn same_path(a: &str, b: &str) -> bool {
    norm(a) == norm(b)
}

/// the checked-out branch of the repository at `dir`, read from HEAD (no git process).
pub fn head_branch(dir: &Path) -> Option<String> {
    let mut git_dir = dir.join(".git");
    if std::fs::metadata(&git_dir).ok()?.is_file() {
        // a worktree or submodule: .git is a file pointing at the real git directory.
        let pointer = std::fs::read_to_string(&git_dir).ok()?;
        git_dir = resolve(&dir.join(js::trim(gitdir_line(&pointer)?)));
    }
    let head = std::fs::read_to_string(git_dir.join("HEAD")).ok()?;
    head.trim().strip_prefix("ref: refs/heads/").map(str::to_string)
}

/// what `/^gitdir:\s*(.+)$/m` captures in a `.git` file: after the first line that starts with "gitdir:" and has
/// something after it, the rest of the line from its first character that isn't white space (white space may
/// run over line ends). when only white space follows to the end, the pattern still captures one character of it.
fn gitdir_line(text: &str) -> Option<&str> {
    let line_starts = text.char_indices().filter(|(_, c)| js::is_line_end(*c)).map(|(i, c)| i + c.len_utf8());
    std::iter::once(0).chain(line_starts).filter_map(|i| text[i..].strip_prefix("gitdir:")).find_map(|rest| {
        let value = rest.trim_start_matches(js::is_space);
        if value.is_empty() {
            return rest.chars().any(|c| !js::is_line_end(c)).then_some("");
        }
        value.split(js::is_line_end).next()
    })
}

/// the git repositories in a project folder: the folder itself when it is one, and those below it, nested ones
/// included, down to `max_depth` levels. hidden folders, dependency and build folders and arco's own worktree
/// folders are skipped, and at most `max_dirs` folders are read, so a large folder stays quick.
pub fn find_repos(root: &Path, max_depth: usize, max_dirs: usize) -> Vec<ProjectRepo> {
    struct Walk<'a> {
        root: &'a Path,
        max_depth: usize,
        max_dirs: usize,
        read: usize,
        repos: Vec<ProjectRepo>,
    }
    impl Walk<'_> {
        fn walk(&mut self, dir: &Path, depth: usize) {
            if dir.join(".git").exists() {
                let rel = dir.strip_prefix(self.root).map(|r| r.to_string_lossy().into_owned()).unwrap_or_default();
                self.repos.push(ProjectRepo {
                    path: dir.to_string_lossy().into_owned(),
                    rel: if rel.is_empty() { ".".into() } else { rel },
                    branch: head_branch(dir),
                });
            }
            if depth >= self.max_depth {
                return;
            }
            self.read += 1;
            if self.read > self.max_dirs {
                return;
            }
            let Ok(entries) = std::fs::read_dir(dir) else { return };
            for e in entries.flatten() {
                let name = e.file_name();
                let name = name.to_string_lossy();
                let is_dir = e.file_type().is_ok_and(|t| t.is_dir());
                if !is_dir || name.starts_with('.') || SKIP.contains(&name.as_ref()) || name.ends_with(".arco") {
                    continue;
                }
                self.walk(&e.path(), depth + 1);
            }
        }
    }
    let root = resolve(root);
    let mut w = Walk { root: &root, max_depth, max_dirs, read: 0, repos: Vec::new() };
    w.walk(&root, 0);
    let mut repos = w.repos;
    repos.sort_by(|a, b| match (a.rel.as_str(), b.rel.as_str()) {
        (".", _) => Ordering::Less,
        (_, ".") => Ordering::Greater,
        (a, b) => compare_names(a, b),
    });
    repos
}

/// two names compared as `a.localeCompare(b, undefined, { sensitivity: "base" })` compares them: case ignored,
/// and spaces, then punctuation and symbols, then digits, then letters, in the root collation's order (exact
/// for ASCII names; other letters by their lowercase).
pub fn compare_names(a: &str, b: &str) -> Ordering {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    let key = |c: char| -> (u8, usize, char) {
        if c.is_whitespace() {
            (0, 0, c)
        } else if let Some(i) = PUNCTUATION.find(c) {
            (1, i, c)
        } else if c.is_ascii_digit() {
            (2, 0, c)
        } else if c.is_alphabetic() {
            (3, 0, c.to_lowercase().next().unwrap_or(c))
        } else {
            (4, 0, c)
        }
    };
    a.chars().map(key).cmp(b.chars().map(key))
}

/// `base`, or `base-2`, `base-3`… when that name is taken (names compare without case).
pub fn unique_name(base: &str, taken: &[String]) -> String {
    let used: Vec<String> = taken.iter().map(|t| t.to_lowercase()).collect();
    if !used.contains(&base.to_lowercase()) {
        return base.to_string();
    }
    let mut n = 2;
    while used.contains(&format!("{base}-{n}").to_lowercase()) {
        n += 1;
    }
    format!("{base}-{n}")
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

    use super::*;

    fn repo(dir: &Path) {
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
    }

    #[test]
    fn repositories_are_found_inside_a_project_and_the_rest_skipped() {
        let tmp = tempfile::tempdir().unwrap();
        let product = tmp.path().join("product");
        for r in ["", "backend", "frontend", "admin/panel", "node_modules/dep", ".cache/thing", "backend.arco/task"] {
            repo(&product.join(r));
        }
        std::fs::create_dir_all(product.join("docs")).unwrap();
        // four levels down: past the depth looked at.
        repo(&product.join("a/b/c/d"));
        let found = find_repos(&product, 3, 3000);
        let rels: Vec<String> = found.iter().map(|r| r.rel.replace('\\', "/")).collect();
        assert_eq!(rels, [".", "admin/panel", "backend", "frontend"]);
        assert!(found.iter().all(|r| r.branch.as_deref() == Some("main")));
        assert_eq!(found[0].path, resolve(&product).to_string_lossy());
    }

    #[test]
    fn a_worktree_s_branch_is_read_through_its_git_file() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("main-repo/.git/worktrees/wt");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("HEAD"), "ref: refs/heads/arco/fix\n").unwrap();
        let wt = tmp.path().join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: ../main-repo/.git/worktrees/wt\r\n").unwrap();
        assert_eq!(head_branch(&wt).as_deref(), Some("arco/fix"));
        std::fs::write(real.join("HEAD"), "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n").unwrap();
        assert_eq!(head_branch(&wt), None);
        assert_eq!(head_branch(tmp.path()), None);
    }

    #[test]
    fn the_gitdir_line_is_read_as_the_typescript_pattern_reads_it() {
        assert_eq!(gitdir_line("gitdir: ../a/.git/worktrees/x\r\n"), Some("../a/.git/worktrees/x"));
        assert_eq!(gitdir_line("other\ngitdir:../b"), Some("../b"));
        assert_eq!(gitdir_line("gitdir:\ngitdir: x"), Some("gitdir: x"));
        assert_eq!(gitdir_line("gitdir: \n"), Some(""));
        assert_eq!(gitdir_line("gitdir:"), None);
        assert_eq!(gitdir_line("worktree: x"), None);
    }

    #[test]
    fn names_compare_as_the_typescript_daemon_sorts_them() {
        let mut names = vec!["zeta", "Alpha", "apps2", "apps\\web", "apps_x", "beta", "10x", "9x", "Beta-2"];
        names.sort_by(|a, b| compare_names(a, b));
        assert_eq!(names, ["10x", "9x", "Alpha", "apps_x", "apps\\web", "apps2", "beta", "Beta-2", "zeta"]);
    }

    #[test]
    fn names_stay_unique_without_case() {
        let taken = vec!["product".to_string(), "Product-2".to_string()];
        assert_eq!(unique_name("solo", &taken), "solo");
        assert_eq!(unique_name("Product", &taken), "Product-3");
    }

    #[test]
    fn paths_compare_resolved_and_without_a_trailing_separator() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("x");
        let s = p.to_string_lossy().into_owned();
        assert!(same_path(&s, &format!("{s}{}", std::path::MAIN_SEPARATOR)));
        assert!(same_path(&s, &p.join("y").join("..").to_string_lossy()));
        assert!(!same_path(&s, &tmp.path().join("z").to_string_lossy()));
    }
}
