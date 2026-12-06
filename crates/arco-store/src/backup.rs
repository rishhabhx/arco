//! the copy made before a migration: going back to an older arco needs the store as that one left it.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;

use crate::StoreError;

/// how many copies are kept, newest by modification time.
const KEEP: usize = 3;

/// copies the store to `<backups>/arco-v<from>-<UTC time>.db` and keeps the newest three such copies.
pub(crate) fn copy_before_migrating(
    db: &Connection,
    file: &Path,
    backups: &Path,
    from: usize,
) -> Result<(), StoreError> {
    std::fs::create_dir_all(backups)?;
    let base = file.file_stem().map_or_else(|| "arco".into(), |s| s.to_string_lossy().into_owned());
    let stem = format!("{base}-v{from}-{}", file_time(SystemTime::now()));
    let mut name = format!("{stem}.db");
    let mut n = 2;
    while backups.join(&name).exists() {
        name = format!("{stem}-{n}.db");
        n += 1;
    }
    db.execute("VACUUM INTO ?1", [backups.join(&name).to_string_lossy()])?;

    let prefix = format!("{base}-v");
    let mut copies: Vec<(SystemTime, String)> = std::fs::read_dir(backups)?
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let at = e.metadata().and_then(|m| m.modified()).ok()?;
            (name.starts_with(&prefix) && name.ends_with(".db")).then_some((at, name))
        })
        .collect();
    copies.sort();
    let old = copies.len().saturating_sub(KEEP);
    for (_, name) in copies.into_iter().take(old) {
        // a copy that can't be removed now is removed after a later migration.
        let _removed = std::fs::remove_file(backups.join(name));
    }
    Ok(())
}

/// A UTC time as ISO 8601 with ":" and "." written as "-", as the TypeScript daemon names its copies:
/// `2026-12-06T08-30-05-123Z`.
pub(crate) fn file_time(at: SystemTime) -> String {
    let ms = at.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let secs = ms / 1000;
    let (days, day_secs) = (secs / 86_400, secs % 86_400);
    let (year, month, day) = civil_from_days(i64::try_from(days).unwrap_or(0));
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}-{:02}-{:02}-{:03}Z",
        day_secs / 3600,
        day_secs % 3600 / 60,
        day_secs % 60,
        ms % 1000
    )
}

/// the calendar date of a day counted from 1970-01-01 (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::file_time;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn copies_are_named_by_utc_time_as_the_typescript_daemon_names_them() {
        let at = |ms: u64| file_time(UNIX_EPOCH + Duration::from_millis(ms));
        assert_eq!(at(1_765_000_000_123), "2025-12-06T05-46-40-123Z");
        assert_eq!(at(951_782_400_000), "2000-02-29T00-00-00-000Z");
        assert_eq!(at(4_102_444_799_999), "2099-12-31T23-59-59-999Z");
    }
}
