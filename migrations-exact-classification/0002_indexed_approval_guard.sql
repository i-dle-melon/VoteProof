-- Apply in one atomic batch after 0001_case_sha256.sql.
-- The lookup is shared with the Worker by the equivalence check in the native test.
DROP TRIGGER case_sha_approval_guard;
CREATE TRIGGER case_sha_approval_guard BEFORE UPDATE OF status ON cases
 WHEN NEW.status='approved' AND OLD.status='pending' AND NEW.member_id IS NOT NULL
 AND (SELECT enabled FROM case_sha256_control WHERE id=1)=1
 AND EXISTS(
WITH reviewed AS MATERIALIZED (
 SELECT id,member_id,campaign_id,created_at FROM cases
 WHERE id=NEW.id AND status='pending' AND member_id IS NOT NULL
 AND EXISTS(SELECT 1 FROM case_sha256_control WHERE id=1 AND enabled=1)
), fingerprints AS MATERIALIZED (
 SELECT c.id,c.member_id,c.campaign_id,i.expected_sha256 AS sha256
 FROM reviewed c
 CROSS JOIN proof_upload_intents i ON i.consumed_case_id=c.id AND i.state='consumed'
  AND i.member_id=c.member_id AND i.campaign_id=c.campaign_id
 CROSS JOIN case_files f ON f.upload_intent_id=i.session_id
  AND f.id=i.proof_id AND f.object_key=i.object_key AND f.size=i.size AND f.etag IS NOT NULL
 UNION
 SELECT c.id,c.member_id,c.campaign_id,h.sha256
 FROM reviewed c
 CROSS JOIN case_files f ON f.case_id=c.id
 CROSS JOIN proof_exact_hashes h ON h.file_id=f.id
  AND h.source_etag=f.etag AND h.source_size=f.size
  AND h.case_internal_id=c.id AND h.case_created_at=c.created_at
 CROSS JOIN proof_duplicate_jobs j ON j.file_id=h.file_id AND j.sha256=h.sha256
  AND j.member_id=c.member_id AND j.campaign_id=c.campaign_id
), other AS (
 SELECT c.id AS case_internal_id,c.case_id,c.version,c.created_at
 FROM fingerprints own
 CROSS JOIN proof_upload_intents i ON i.member_id=own.member_id AND i.campaign_id=own.campaign_id
  AND i.expected_sha256=own.sha256 AND i.state='consumed'
  AND i.member_id IS NOT NULL AND i.consumed_case_id IS NOT NULL AND i.consumed_case_id<>own.id
 CROSS JOIN case_files f ON f.upload_intent_id=i.session_id
  AND f.id=i.proof_id AND f.object_key=i.object_key AND f.size=i.size AND f.etag IS NOT NULL
 CROSS JOIN cases c ON c.id=i.consumed_case_id AND c.member_id=i.member_id AND c.campaign_id=i.campaign_id
 WHERE c.status IN('approved','completed')
 UNION ALL
 SELECT c.id,c.case_id,c.version,c.created_at
 FROM fingerprints own
 CROSS JOIN proof_duplicate_jobs j ON j.member_id=own.member_id AND j.campaign_id=own.campaign_id
  AND j.sha256=own.sha256
 CROSS JOIN proof_exact_hashes h ON h.file_id=j.file_id AND h.sha256=j.sha256
 CROSS JOIN case_files f ON f.id=h.file_id AND f.etag=h.source_etag AND f.size=h.source_size
 CROSS JOIN cases c ON c.id=f.case_id AND c.id=h.case_internal_id AND c.created_at=h.case_created_at
  AND c.member_id=j.member_id AND c.campaign_id=j.campaign_id
 WHERE c.id<>own.id AND c.status IN('approved','completed')
)
 SELECT other.case_internal_id AS id,other.case_id,other.version FROM other
 )
 BEGIN
  SELECT RAISE(ABORT,'EXACT_DUPLICATE_APPROVAL_BLOCKED');
 END;
