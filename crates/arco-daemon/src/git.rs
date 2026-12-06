//! the git questions sessions ask (`packages/core/src/git/git.ts`): which repository a folder is in, which
//! checkout, and on which branch.

use std::path::Path;
use std::time::Duration;

use crate::coordination::projects::resolve;

/// how long a git question may take.
const LIMIT: Duration = Duration::from_secs(60);

/// what git printed, when it ran and succeeded.
async fn git(args: &[&str], cwd: &Path, env: &[(String, String)]) -> Option<String> {
    let argv: Vec<String> = std::iter::once("git").chain(args.iter().copied()).map(String::from).collect();
    let mut env = env.to_vec();
    env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
    let r = arco_os::capture(&argv, Some(cwd), &env, LIMIT).await.ok()?;
    (r.code == 0).then_some(r.out)
}

/// the top of the checkout `cwd` is in (a linked worktree's own), or none outside git.
pub(crate) async fn worktree_root(cwd: &Path, env: &[(String, String)]) -> Option<String> {
    let out = git(&["rev-parse", "--show-toplevel"], cwd, env).await?;
    Some(resolve(Path::new(out.trim())).to_string_lossy().into_owned())
}

/// the main repository's root (the checkout that owns .git), even when `cwd` is in a linked worktree.
pub(crate) async fn main_repo_root(cwd: &Path, env: &[(String, String)]) -> Option<String> {
    let out = git(&["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, env).await?;
    let common = resolve(Path::new(out.trim()));
    let root = if common.file_name().is_some_and(|n| n == ".git") { common.parent()?.to_path_buf() } else { common };
    Some(root.to_string_lossy().into_owned())
}

/// the branch checked out in `cwd`, or none when HEAD is detached.
pub(crate) async fn current_branch(cwd: &Path, env: &[(String, String)]) -> Option<String> {
    let out = git(&["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, env).await?;
    Some(out.trim().to_string())
}
