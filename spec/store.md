# The store

What the daemon keeps in SQLite. Either implementation of the daemon must be able to open the store the other one
left, so both follow this.

- **The file:** `<ARCO_HOME>/arco.db`, opened with `journal_mode = WAL`, `busy_timeout = 3000` and
  `foreign_keys = ON`.
- **Its version:** `PRAGMA user_version` is the number of migrations applied.
- **Migrations** are the files in `store/`, applied in name order. Each one runs in a transaction that also sets
  `user_version` to its number. There are no down migrations.
- **Before migrating a store that already has data** (version above 0 and below the newest), the daemon copies it
  with `VACUUM INTO` to `<ARCO_HOME>/backups/arco-v<version>-<UTC time, ISO 8601 with ":" and "." as "-">.db`
  (`-2`, `-3`, ... if that name is taken). Only the newest three copies are kept, by modification time.
- **A store from a newer arco** (a version above the newest migration) is refused, not touched. The daemon fails
  with reason `database_newer` and suggests `arco update`.

## Columns that hold JSON or flags

- `sessions.meta` and `events.data`: a JSON object, `{}` when empty.
- `devices.scopes` and `pairings.scopes`: a JSON array of scope names; `devices.public_key`: a P-256 public JWK
  (`kty`, `crv`, `x`, `y`). `pairings.hash` is the SHA-256 (base64url) of a pairing's secret, which isn't kept.
- `host`: key-value rows about this host; `id` is its host id, made once.
- `sessions.done` and `accounts.is_default`: 0 or 1.
- Times (`created_at`, `updated_at`, `ts`, ...): milliseconds since the Unix epoch.

The rows map to `SessionInfo`, `AccountInfo` and `ProjectInfo` in `packages/core/src/types.ts`: snake_case columns
become camelCase fields, `done` and `isDefault` become booleans, and `meta` is parsed.
