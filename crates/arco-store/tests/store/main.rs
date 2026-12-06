//! the store opens what the TypeScript daemon makes, migrates as spec/store.md says, and reads rows the same.
#![allow(clippy::unwrap_used, reason = "a test stops at the first surprise")]

use arco_store::{MIGRATIONS, Store, StoreError};
use rusqlite::Connection;
use serde_json::json;

fn backups(dir: &std::path::Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(dir.join("backups")) else { return Vec::new() };
    entries.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
}

#[test]
fn a_new_store_gets_every_migration_and_no_copy() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("arco.db")).unwrap();
    assert_eq!(store.version().unwrap(), i64::try_from(MIGRATIONS.len()).unwrap());
    assert!(backups(dir.path()).is_empty());
}

#[test]
fn an_older_store_is_copied_then_migrated_and_three_copies_are_kept() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("arco.db");
    for round in 0..4 {
        {
            let db = Connection::open(&file).unwrap();
            if round == 0 {
                db.execute_batch(MIGRATIONS[0]).unwrap();
            } else {
                db.execute_batch("DROP TABLE projects; ALTER TABLE accounts DROP COLUMN gateway;").unwrap();
            }
            db.pragma_update(None, "user_version", 1).unwrap();
        }
        let store = Store::open(&file).unwrap();
        assert_eq!(store.version().unwrap(), 3);
        // copies made in the same millisecond still get names of their own.
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let copies = backups(dir.path());
    assert_eq!(copies.len(), 3, "{copies:?}");
    assert!(copies.iter().all(|c| c.starts_with("arco-v1-") && c.ends_with(".db")), "{copies:?}");
}

#[test]
fn a_store_from_a_newer_arco_is_refused_and_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("arco.db");
    Connection::open(&file).unwrap().pragma_update(None, "user_version", 99).unwrap();
    let Err(e) = Store::open(&file) else { panic!("a newer store was opened") };
    assert!(matches!(e, StoreError::Newer { version: 99, known: 3, .. }));
    assert_eq!(e.reason(), "database_newer");
    assert!(e.to_string().contains("newer arco (database version 99; this arco knows 3)"), "{e}");
    let v: i64 = Connection::open(&file).unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
    assert_eq!(v, 99);
}

#[test]
fn rows_read_as_the_protocol_carries_them() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("arco.db");
    let store = Store::open(&file).unwrap();
    let db = Connection::open(&file).unwrap();
    db.execute_batch(
        r#"INSERT INTO sessions (id, title, kind, agent, account_id, repo_path, worktree_path, branch, base_ref, status,
             attention, done, agent_session_id, pid, exit_code, prompt, parent_id, created_at, updated_at,
             last_activity_at, cols, rows, meta)
           VALUES ('ab12cd', 'fix the cart', 'task', 'claude', 'claude:default', '/r', '/r.arco/fix', 'arco/fix', 'main',
             'waiting', 'permission', 1, 'native-1', NULL, 0, 'fix it', NULL, 1000, 2000, 1500, 100, 30,
             '{"taskType":"bugfix","changed":{"files":1}}');
           INSERT INTO accounts (id, provider, label, profile_dir, is_default, created_at, gateway)
           VALUES ('claude:work', 'claude', 'work', '/p', 1, 5, NULL);
           INSERT INTO projects (id, name, path, created_at, opened_at) VALUES ('p1', 'shop', '/r', 7, NULL);"#,
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(store.list_sessions().unwrap()).unwrap(),
        json!([{
            "id": "ab12cd", "title": "fix the cart", "kind": "task", "agent": "claude", "accountId": "claude:default",
            "repoPath": "/r", "worktreePath": "/r.arco/fix", "branch": "arco/fix", "baseRef": "main",
            "status": "waiting", "attention": "permission", "done": true, "agentSessionId": "native-1", "pid": null,
            "exitCode": 0, "prompt": "fix it", "parentId": null, "createdAt": 1000, "updatedAt": 2000,
            "lastActivityAt": 1500, "attached": 0, "cols": 100, "rows": 30,
            "meta": { "taskType": "bugfix", "changed": { "files": 1 } }
        }])
    );
    assert_eq!(store.get_session("ab12cd").unwrap().map(|s| s.title), Some("fix the cart".to_string()));
    assert_eq!(store.get_session("nope").unwrap(), None);
    assert_eq!(
        serde_json::to_value(store.list_accounts().unwrap()).unwrap(),
        json!([{ "id": "claude:work", "provider": "claude", "label": "work", "profileDir": "/p", "createdAt": 5,
                 "isDefault": true, "gateway": null }])
    );
    assert_eq!(
        serde_json::to_value(store.list_projects().unwrap()).unwrap(),
        json!([{ "id": "p1", "name": "shop", "path": "/r", "createdAt": 7, "openedAt": null }])
    );
}

#[test]
fn projects_are_saved_renamed_opened_and_forgotten() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("arco.db")).unwrap();
    let shop = arco_store::ProjectInfo {
        id: "p1".into(),
        name: "shop".into(),
        path: "/r/shop".into(),
        created_at: 7,
        opened_at: None,
    };
    store.insert_project(&shop).unwrap();
    store.insert_project(&arco_store::ProjectInfo { id: "p2".into(), created_at: 9, ..shop.clone() }).unwrap();
    store.update_project("p1", Some("Shop"), None).unwrap();
    store.update_project("p2", None, Some(42)).unwrap();
    let listed = store.list_projects().unwrap();
    assert_eq!(
        listed.iter().map(|p| (p.id.as_str(), p.name.as_str(), p.opened_at)).collect::<Vec<_>>(),
        [("p1", "Shop", None), ("p2", "shop", Some(42))]
    );
    store.delete_project("p1").unwrap();
    assert_eq!(store.list_projects().unwrap().len(), 1);
}

#[test]
fn sessions_are_saved_changed_and_their_events_noted() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("arco.db");
    let store = Store::open(&file).unwrap();
    let mut s = arco_store::SessionInfo {
        id: "ab12cd".into(),
        title: "shell".into(),
        kind: "shell".into(),
        agent: "shell".into(),
        account_id: None,
        repo_path: None,
        worktree_path: "/w".into(),
        branch: None,
        base_ref: None,
        status: "starting".into(),
        attention: None,
        done: false,
        agent_session_id: None,
        pid: None,
        exit_code: None,
        prompt: None,
        parent_id: None,
        created_at: 1,
        updated_at: 1,
        last_activity_at: None,
        attached: 0,
        cols: 120,
        rows: 32,
        meta: json!({ "statusSource": "none" }),
    };
    store.insert_session(&s).unwrap();
    assert_eq!(store.get_session("ab12cd").unwrap().unwrap(), s);
    s.status = "exited".into();
    s.exit_code = Some(0);
    s.updated_at = 5;
    s.meta = json!({ "statusSource": "none", "phase": null });
    store.save_session(&s).unwrap();
    assert_eq!(store.get_session("ab12cd").unwrap().unwrap(), s);
    store.add_event("ab12cd", "exited", &json!({ "code": 0 }), 6).unwrap();
    let n: i64 = Connection::open(&file)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM events WHERE session_id = 'ab12cd' AND type = 'exited'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
}
