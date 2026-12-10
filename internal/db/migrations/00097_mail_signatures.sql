-- +goose Up
-- Workspace-wide named email signatures (sig_...). Sending Identities point to
-- signatures for new messages and replies/forwards via new_signature_id and
-- reply_signature_id; the legacy signature_* columns on mail_identities remain
-- unused and are kept only to avoid a SQLite table rebuild / preserve rollback.
CREATE TABLE mail_signatures (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    body_html TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
);

CREATE INDEX idx_mail_signatures_workspace
    ON mail_signatures (workspace_id, created_at ASC, id ASC);

ALTER TABLE mail_identities ADD COLUMN new_signature_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_identities ADD COLUMN reply_signature_id TEXT NOT NULL DEFAULT '';

-- Backfill every existing Sending Identity with a non-empty signature_html into
-- its own named Workspace signature with a UUIDv7-shaped sig_ ID.
UPDATE mail_identities
SET new_signature_id = 'sig_' ||
    lower(hex(randomblob(4))) || '-' ||
    lower(hex(randomblob(2))) || '-' ||
    '7' || substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
    substr('89ab', (random() & 3) + 1, 1) || substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
    lower(hex(randomblob(6)))
WHERE trim(signature_html) <> ''
  AND new_signature_id = '';

UPDATE mail_identities
SET reply_signature_id = new_signature_id
WHERE new_signature_id <> ''
  AND signature_on_replies = 1
  AND reply_signature_id = '';

WITH base AS (
    SELECT
        id AS identity_id,
        workspace_id,
        new_signature_id AS sig_id,
        trim(email) AS trimmed_email,
        signature_html,
        signature_text,
        created_at,
        updated_at,
        is_primary,
        CASE
            WHEN trim(display_name) <> '' THEN trim(substr(trim(display_name), 1, 100))
            WHEN trim(email) <> '' THEN trim(substr(trim(email), 1, 100))
            ELSE 'Signature'
        END AS raw_name
    FROM mail_identities
    WHERE new_signature_id <> ''
      AND NOT EXISTS (
          SELECT 1 FROM mail_signatures ms WHERE ms.id = mail_identities.new_signature_id
      )
),
with_counts AS (
    SELECT
        *,
        COUNT(*) OVER (PARTITION BY workspace_id, lower(raw_name)) AS name_count
    FROM base
),
disambiguated AS (
    SELECT
        *,
        CASE
            WHEN name_count > 1 AND lower(raw_name) <> lower(trimmed_email) AND trimmed_email <> ''
                THEN trim(substr(raw_name, 1, 100 - length(substr(trimmed_email, 1, 96)) - 3))
                    || ' (' || substr(trimmed_email, 1, 96) || ')'
            ELSE raw_name
        END AS candidate_name
    FROM with_counts
),
numbered AS (
    SELECT
        *,
        ROW_NUMBER() OVER (
            PARTITION BY workspace_id, lower(candidate_name)
            ORDER BY is_primary DESC, created_at ASC, identity_id ASC
        ) AS dup_rn
    FROM disambiguated
)
INSERT INTO mail_signatures (id, workspace_id, name, body_html, body_text, version, created_at, updated_at)
SELECT
    sig_id,
    workspace_id,
    CASE
        WHEN dup_rn = 1 THEN trim(substr(candidate_name, 1, 100))
        ELSE trim(substr(candidate_name, 1, 100 - length(' (' || dup_rn || ')'))) || ' (' || dup_rn || ')'
    END,
    signature_html,
    signature_text,
    1,
    created_at,
    updated_at
FROM numbered
ORDER BY workspace_id ASC, created_at ASC, identity_id ASC;

-- +goose Down
ALTER TABLE mail_identities DROP COLUMN reply_signature_id;
ALTER TABLE mail_identities DROP COLUMN new_signature_id;
DROP INDEX IF EXISTS idx_mail_signatures_workspace;
DROP TABLE IF EXISTS mail_signatures;
