//! accounts as the daemon keeps them (`packages/core/src/accounts/accounts.ts`). each provider has an implicit
//! "default" account (no profile folder) that uses whatever the user is already signed in with.

use arco_store::{AccountInfo, Store, StoreError};

use crate::now_ms;

/// the agents accounts are kept for (`PROVIDERS`).
pub(crate) const PROVIDERS: [&str; 6] = ["claude", "codex", "opencode", "antigravity", "grok", "fx"];

/// every provider's default account, made when it's missing.
pub(crate) fn ensure_default_accounts(store: &Store) -> Result<(), StoreError> {
    let existing: Vec<String> = store.list_accounts()?.into_iter().map(|a| a.id).collect();
    for provider in PROVIDERS {
        let id = format!("{provider}:default");
        if !existing.contains(&id) {
            store.insert_account(&AccountInfo {
                id,
                provider: provider.into(),
                label: "default".into(),
                profile_dir: None,
                created_at: now_ms(),
                is_default: true,
                gateway: None,
            })?;
        }
    }
    Ok(())
}
