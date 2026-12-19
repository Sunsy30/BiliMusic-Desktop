//! Keep a durable intent across the filesystem / SQLite commit boundary.
//! Never discover work by scanning user folders or trusting a filename prefix.
use super::{FileIdentity, RemoveDownloadError as Error};
use crate::infrastructure::atomic_file;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

pub(super) fn prepare(c: &Connection, id: &str) -> Result<String, Error> {
    let token = uuid::Uuid::new_v4().to_string();
    c.execute(
        "INSERT INTO download_removals(download_id, token, target_path, file_identity)
         SELECT id, ?2, target_path, file_identity FROM downloads
         WHERE id=?1 AND status='completed' AND file_identity IS NOT NULL",
        params![id, token],
    )?;
    Ok(token)
}

fn staged_path(path: &Path, token: &str) -> Result<PathBuf, Error> {
    let nonce = uuid::Uuid::parse_str(token).map_err(|_| Error::FileUnavailable)?;
    if path.file_name().is_none() {
        return Err(Error::FileUnavailable);
    }
    Ok(path.with_file_name(format!(".bilimusic-remove-{nonce}.tmp")))
}

fn matches_file(path: &Path, fingerprint: &str) -> Result<bool, Error> {
    match FileIdentity::of_path(path) {
        Ok(actual) => Ok(actual.fingerprint() == fingerprint),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::InvalidInput) => Ok(false),
        Err(_) => Err(Error::FileUnavailable),
    }
}

pub(super) fn stage(
    tx: &Transaction<'_>,
    id: &str,
    token: &str,
    path: &str,
    fingerprint: &str,
) -> Result<(), Error> {
    let target = Path::new(path);
    if !matches_file(target, fingerprint)? {
        return Ok(());
    }
    // Hold the SQLite write lock while moving the file. Recovery on a second
    // connection either observes this commit or the original pending intent.
    if tx.execute(
        "UPDATE download_removals SET committed=1
         WHERE download_id=?1 AND token=?2 AND target_path=?3 AND file_identity=?4 AND committed=0",
        params![id, token, path, fingerprint],
    )? != 1
    {
        return Err(Error::FileUnavailable);
    }
    let staged = staged_path(target, token)?;
    atomic_file::publish(target, &staged).map_err(|_| Error::FileUnavailable)?;
    // A platform can fall back to hard-link publication. If the source remains,
    // abort and have rollback remove just the extra link.
    if !matches_file(&staged, fingerprint)? {
        // The user replaced the source between the check and the move. Return
        // that entry without overwriting anything or adopting it as ours.
        if let Err(error) = atomic_file::publish(&staged, target) {
            if error.kind() != ErrorKind::AlreadyExists {
                return Err(Error::FileUnavailable);
            }
            atomic_file::publish(&staged, &recovery_path(target, token))
                .map_err(|_| Error::FileUnavailable)?;
        }
        return Err(Error::FileUnavailable);
    }
    if matches_file(target, fingerprint)? {
        return Err(Error::FileUnavailable);
    }
    Ok(())
}

fn recovery_path(target: &Path, token: &str) -> PathBuf {
    let mut recovered = target.with_file_name(format!("BiliMusic-recovered-{token}"));
    if let Some(extension) = target.extension() {
        recovered.set_extension(extension);
    }
    recovered
}

fn restore(
    tx: &Transaction<'_>,
    id: &str,
    target: &Path,
    staged: &Path,
    token: &str,
    fingerprint: &str,
) -> Result<(), Error> {
    // A concurrent creator owns the original name. Recover to a sibling and
    // rebind only the matching row. The deterministic name also covers a crash
    // between publishing that sibling and committing the new path.
    let alternate = recovery_path(target, token);
    if matches_file(staged, fingerprint)? {
        let destination = match atomic_file::publish(staged, target) {
            Ok(()) => target,
            Err(e)
                if e.kind() == ErrorKind::AlreadyExists && matches_file(target, fingerprint)? =>
            {
                target
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                if !matches_file(&alternate, fingerprint)? {
                    atomic_file::publish(staged, &alternate).map_err(|_| Error::FileUnavailable)?;
                }
                &alternate
            }
            Err(_) => return Err(Error::FileUnavailable),
        };
        if matches_file(staged, fingerprint)? && matches_file(destination, fingerprint)? {
            fs::remove_file(staged).map_err(|_| Error::FileUnavailable)?;
        }
    }
    if matches_file(&alternate, fingerprint)? {
        tx.execute(
            "UPDATE downloads SET target_path=?1 WHERE id=?2 AND target_path=?3 AND file_identity=?4 AND status='completed'",
            params![alternate.to_string_lossy(), id, target.to_string_lossy(), fingerprint],
        )?;
    }
    Ok(())
}

pub(super) fn finish(c: &Connection, id: &str) -> Result<(), Error> {
    let tx = Transaction::new_unchecked(c, TransactionBehavior::Immediate)?;
    let intent = tx.query_row(
        "SELECT token,target_path,file_identity,committed FROM download_removals WHERE download_id=?1",
        [id],
        |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,bool>(3)?)),
    ).optional()?;
    let Some((token, path, fingerprint, committed)) = intent else {
        return Ok(());
    };
    let target = Path::new(&path);
    let staged = staged_path(target, &token)?;
    if committed {
        if matches_file(&staged, &fingerprint)? {
            fs::remove_file(&staged).map_err(|_| Error::FileUnavailable)?;
        }
    } else {
        restore(&tx, id, target, &staged, &token, &fingerprint)?;
    }
    tx.execute("DELETE FROM download_removals WHERE download_id=?1", [id])?;
    tx.commit()?;
    Ok(())
}

pub(super) fn recover(c: &Connection) -> Result<(), Error> {
    let ids = c
        .prepare("SELECT download_id FROM download_removals")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut result = Ok(());
    for id in ids {
        if let Err(error) = finish(c, &id) {
            result = Err(error);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::{database::Database, repositories::downloads::DownloadRepository};

    fn fixture() -> (tempfile::TempDir, Database, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_at(dir.path().to_owned()).unwrap();
        let audio = dir.path().join("song.m4a");
        fs::write(&audio, b"audio").unwrap();
        {
            let c = db.0.lock().unwrap();
            c.execute_batch("INSERT INTO source_items(id,provider,bvid,cid) VALUES ('source','bilibili','BVTEST00001',1);
                INSERT INTO tracks(id,source_item_id,title) VALUES ('track','source','歌曲');").unwrap();
            DownloadRepository::create(&c, "done", "track", audio.to_str().unwrap()).unwrap();
            DownloadRepository::complete(&c, "done", 5).unwrap();
        }
        (dir, db, audio)
    }

    fn pending(c: &Connection) -> i64 {
        c.query_row("SELECT count(*) FROM download_removals", [], |row| {
            row.get(0)
        })
        .unwrap()
    }

    #[test]
    fn failed_commit_never_overwrites_a_new_arrival_and_retry_keeps_it() {
        let (_dir, db, audio) = fixture();
        let c = db.0.lock().unwrap();
        c.execute_batch("CREATE TABLE remove_guard(download_id TEXT NOT NULL REFERENCES downloads(id) DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO remove_guard VALUES('done');").unwrap();
        let result = DownloadRepository::remove_with_hook(&c, "done", || {
            fs::write(&audio, b"user replacement").unwrap();
        });
        assert!(matches!(result, Err(Error::Database(_))));
        assert_eq!(fs::read(&audio).unwrap(), b"user replacement");
        let restored = DownloadRepository::existing_file(&c, "track")
            .unwrap()
            .unwrap();
        assert_eq!(fs::read(&restored).unwrap(), b"audio");
        assert_eq!(pending(&c), 0);
        c.execute("DELETE FROM remove_guard", []).unwrap();
        DownloadRepository::remove(&c, "done").unwrap();
        assert!(!Path::new(&restored).exists());
        assert_eq!(fs::read(audio).unwrap(), b"user replacement");
    }

    fn interrupt(db: Database, target: &Path, commit: bool) -> PathBuf {
        let c = db.0.lock().unwrap();
        let token = prepare(&c, "done").unwrap();
        let staged = staged_path(target, &token).unwrap();
        if commit {
            DownloadRepository::remove_record(&c, "done", &token, || {}).unwrap();
        } else {
            let tx = c.unchecked_transaction().unwrap();
            let fingerprint = FileIdentity::of_path(target).unwrap().fingerprint();
            stage(&tx, "done", &token, target.to_str().unwrap(), &fingerprint).unwrap();
            // Closing a connection with an unfinished removal rolls the SQL back.
        }
        assert!(!target.exists());
        assert_eq!(pending(&c), 1);
        assert_eq!(fs::read(&staged).unwrap(), b"audio");
        staged
    }

    #[test]
    fn reopen_restores_before_commit_and_finishes_cleanup_after_commit() {
        for commit in [false, true] {
            let (dir, db, audio) = fixture();
            let staged = interrupt(db, &audio, commit);
            let unrelated = dir.path().join(".bilimusic-remove-unrelated.tmp");
            fs::write(&unrelated, b"user").unwrap();
            if commit {
                fs::write(&audio, b"replacement").unwrap();
            }
            for _ in 0..2 {
                let reopened = Database::open_at(dir.path().to_owned()).unwrap();
                let c = reopened.0.lock().unwrap();
                assert_eq!(pending(&c), 0);
                assert!(!staged.exists());
                assert_eq!(fs::read(&unrelated).unwrap(), b"user");
                assert_eq!(
                    DownloadRepository::status(&c, "done").unwrap().is_none(),
                    commit
                );
                assert_eq!(
                    fs::read_to_string(&audio).unwrap(),
                    if commit { "replacement" } else { "audio" }
                );
            }
        }
    }

    #[test]
    fn recovery_retries_without_overwriting_an_occupied_backup_name() {
        let (dir, db, audio) = fixture();
        let staged = interrupt(db, &audio, false);
        let reopened = Connection::open(dir.path().join("resonance.sqlite3")).unwrap();
        let token: String = reopened
            .query_row("SELECT token FROM download_removals", [], |row| row.get(0))
            .unwrap();
        let alternate = recovery_path(&audio, &token);
        fs::write(&audio, b"new original").unwrap();
        fs::write(&alternate, b"other backup").unwrap();
        assert!(recover(&reopened).is_err());
        assert_eq!(pending(&reopened), 1);
        assert_eq!(fs::read(&staged).unwrap(), b"audio");
        assert_eq!(fs::read(&alternate).unwrap(), b"other backup");
        fs::remove_file(&alternate).unwrap();
        // Model another interruption just after publishing the recovered audio.
        atomic_file::publish(&staged, &alternate).unwrap();
        recover(&reopened).unwrap();
        assert_eq!(pending(&reopened), 0);
        assert_eq!(fs::read(audio).unwrap(), b"new original");
        assert_eq!(
            DownloadRepository::existing_file(&reopened, "track")
                .unwrap()
                .unwrap(),
            alternate.to_string_lossy()
        );
    }

    #[test]
    fn cleanup_skips_replaced_staging_file() {
        for committed in [true, false] {
            let (dir, db, audio) = fixture();
            let staged = interrupt(db, &audio, committed);
            fs::remove_file(&staged).unwrap();
            fs::write(&staged, b"unrelated replacement").unwrap();
            let reopened = Database::open_at(dir.path().to_owned()).unwrap();
            assert_eq!(pending(&reopened.0.lock().unwrap()), 0);
            assert_eq!(fs::read(staged).unwrap(), b"unrelated replacement");
            assert!(!audio.exists());
        }
    }
}
