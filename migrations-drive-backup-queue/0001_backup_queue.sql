-- Apply as a single transaction after 0025_storage_cold_v1.sql.
-- Only potentially runnable jobs appear here. The relay still checks the
-- original job's due time, attempt limit, root and R2 source state.
CREATE TABLE drive_backup_queue (
  backup_id TEXT PRIMARY KEY NOT NULL REFERENCES proof_backups(id) ON DELETE CASCADE ON UPDATE CASCADE
) WITHOUT ROWID;

CREATE VIEW drive_backup_queue_candidates AS
SELECT b.id AS backup_id, b.file_id
FROM proof_backups b
WHERE ((b.status IN ('pending','failed') AND b.next_attempt_at IS NOT NULL)
    OR (b.status='processing' AND b.lease_until IS NOT NULL))
  AND NOT EXISTS (
    SELECT 1 FROM cold_proofs p WHERE p.file_id=b.file_id AND p.state IN ('verifying','deleting','cold')
  );

CREATE TRIGGER drive_backup_queue_job_insert AFTER INSERT ON proof_backups
BEGIN
  INSERT OR IGNORE INTO drive_backup_queue(backup_id)
  SELECT backup_id FROM drive_backup_queue_candidates WHERE backup_id=NEW.id;
END;

CREATE TRIGGER drive_backup_queue_job_update
AFTER UPDATE OF id,file_id,status,next_attempt_at,lease_until ON proof_backups
WHEN OLD.id IS NOT NEW.id OR OLD.file_id IS NOT NEW.file_id
  OR OLD.status IS NOT NEW.status
  OR (OLD.next_attempt_at IS NULL) IS NOT (NEW.next_attempt_at IS NULL)
  OR (OLD.lease_until IS NULL) IS NOT (NEW.lease_until IS NULL)
BEGIN
  DELETE FROM drive_backup_queue WHERE backup_id=NEW.id
    AND NOT EXISTS (SELECT 1 FROM drive_backup_queue_candidates WHERE backup_id=NEW.id);
  INSERT OR IGNORE INTO drive_backup_queue(backup_id)
  SELECT backup_id FROM drive_backup_queue_candidates WHERE backup_id=NEW.id;
END;

CREATE TRIGGER drive_backup_queue_source_insert AFTER INSERT ON cold_proofs
WHEN NEW.state IN ('verifying','deleting','cold')
BEGIN
  DELETE FROM drive_backup_queue WHERE backup_id IN (
    SELECT id FROM proof_backups WHERE file_id=NEW.file_id
  );
END;

CREATE TRIGGER drive_backup_queue_source_update AFTER UPDATE OF file_id,state ON cold_proofs
WHEN OLD.file_id IS NOT NEW.file_id
  OR (OLD.state IN ('verifying','deleting','cold')) IS NOT (NEW.state IN ('verifying','deleting','cold'))
BEGIN
  DELETE FROM drive_backup_queue WHERE NEW.state IN ('verifying','deleting','cold')
    AND backup_id IN (SELECT id FROM proof_backups WHERE file_id=NEW.file_id);
  INSERT OR IGNORE INTO drive_backup_queue(backup_id)
  SELECT backup_id FROM drive_backup_queue_candidates WHERE file_id=OLD.file_id OR file_id=NEW.file_id;
END;

CREATE TRIGGER drive_backup_queue_source_delete AFTER DELETE ON cold_proofs
WHEN OLD.state IN ('verifying','deleting','cold')
BEGIN
  INSERT OR IGNORE INTO drive_backup_queue(backup_id)
  SELECT backup_id FROM drive_backup_queue_candidates WHERE file_id=OLD.file_id;
END;

INSERT INTO drive_backup_queue(backup_id) SELECT backup_id FROM drive_backup_queue_candidates;
