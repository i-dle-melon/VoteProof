-- This migration installs the hourly maintenance policy without purging data.
CREATE TABLE admin_audit_retention (
  id INTEGER PRIMARY KEY CHECK (id=1),
  next_at INTEGER NOT NULL DEFAULT 0,
  cursors TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(cursors)),
  active_cutoff TEXT
);
INSERT INTO admin_audit_retention(id) VALUES(1);
CREATE INDEX idx_member_status_retention ON member_status_events(created_at,id);
CREATE INDEX idx_member_contact_retention ON admin_member_contact_audit(created_at,id);

DROP TRIGGER admin_audit_no_delete;
CREATE TRIGGER admin_audit_no_delete BEFORE DELETE ON admin_audit_logs
WHEN NOT EXISTS(SELECT 1 FROM admin_audit_retention WHERE id=1 AND OLD.created_at<active_cutoff)
 OR OLD.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
 OR (OLD.target_type='case' AND EXISTS(
   SELECT 1 FROM cases c WHERE c.case_id=OLD.target_id AND (
     c.last_review_id=OLD.id OR (OLD.action='approve' AND c.status IN ('approved','completed'))
     OR (OLD.action='reject' AND c.status='rejected' AND c.version=OLD.target_version)
   )
 ))
BEGIN SELECT RAISE(ABORT, 'Audit records are immutable'); END;

DROP TRIGGER admin_content_audit_no_delete;
CREATE TRIGGER admin_content_audit_no_delete BEFORE DELETE ON admin_content_audit
WHEN NOT EXISTS(SELECT 1 FROM admin_audit_retention WHERE id=1 AND OLD.created_at<active_cutoff)
 OR OLD.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
BEGIN SELECT RAISE(ABORT,'Content audit is immutable'); END;

DROP TRIGGER member_status_events_no_delete;
CREATE TRIGGER member_status_events_no_delete BEFORE DELETE ON member_status_events
WHEN NOT EXISTS(SELECT 1 FROM admin_audit_retention WHERE id=1 AND OLD.created_at<active_cutoff)
 OR OLD.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
 OR (OLD.action='member_block' AND OLD.sequence=(
   SELECT MAX(e.sequence) FROM member_status_events e WHERE e.member_id=OLD.member_id AND e.action='member_block'
 ))
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_MEMBER_STATUS_AUDIT'); END;

DROP TRIGGER admin_member_contact_no_delete;
CREATE TRIGGER admin_member_contact_no_delete BEFORE DELETE ON admin_member_contact_audit
WHEN NOT EXISTS(SELECT 1 FROM admin_audit_retention WHERE id=1 AND OLD.created_at<active_cutoff)
 OR OLD.created_at>=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')
 OR OLD.send_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'IMMUTABLE_MEMBER_CONTACT_AUDIT'); END;
