-- name: ListBirthdaySourceCards :many
SELECT id, first_name, last_name, organization, card FROM contacts
WHERE workspace_id = sqlc.arg(workspace_id) AND id > sqlc.arg(after_id)
ORDER BY id LIMIT sqlc.arg(scan_limit);

-- name: UpsertContactBirthday :exec
INSERT INTO contact_birthdays (contact_id, workspace_id, birth_month, birth_day, birth_mmdd, summary)
VALUES (sqlc.arg(contact_id), sqlc.arg(workspace_id), sqlc.arg(birth_month), sqlc.arg(birth_day), sqlc.arg(birth_mmdd), sqlc.arg(summary))
ON CONFLICT (contact_id) DO UPDATE SET
    workspace_id = excluded.workspace_id,
    birth_month = excluded.birth_month,
    birth_day = excluded.birth_day,
    birth_mmdd = excluded.birth_mmdd,
    summary = excluded.summary;

-- name: DeleteContactBirthday :exec
DELETE FROM contact_birthdays
WHERE workspace_id = sqlc.arg(workspace_id) AND contact_id = sqlc.arg(contact_id);

-- name: ListContactBirthdaysInRange :many
SELECT contact_id, birth_month, birth_day, birth_mmdd, summary
FROM contact_birthdays
WHERE workspace_id = sqlc.arg(workspace_id)
    AND birth_mmdd >= sqlc.arg(min_mmdd)
    AND birth_mmdd <= sqlc.arg(max_mmdd)
    AND (sqlc.arg(include_leap_day) = 1 OR birth_mmdd != 229)
    AND (birth_mmdd, contact_id) > (CAST(sqlc.arg(after_mmdd) AS INTEGER), CAST(sqlc.arg(after_id) AS TEXT))
ORDER BY birth_mmdd, contact_id
LIMIT sqlc.arg(page_limit);
