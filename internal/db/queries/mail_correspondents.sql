-- name: SearchMailCorrespondents :many
-- Recent correspondents of every Mail Account in the Workspace whose address
-- starts with the lowercased prefix, whose domain starts with it, or whose
-- name has a word starting with it. Plain string functions instead of LIKE
-- keep % and _ in the prefix literal. People written to come before people
-- only heard from, then the most recent first. The Workspace's own account
-- addresses are left out.
SELECT
    c.address,
    CAST(max(c.name) AS TEXT) AS name,
    CAST(max(c.last_sent_at) AS TEXT) AS last_sent_at,
    CAST(max(max(c.last_sent_at, c.last_received_at)) AS TEXT) AS last_at
FROM mail_correspondents c
WHERE c.workspace_id = sqlc.arg(workspace_id)
  AND (substr(c.address, 1, length(sqlc.arg(prefix))) = sqlc.arg(prefix)
    OR substr(c.address, instr(c.address, '@') + 1, length(sqlc.arg(prefix))) = sqlc.arg(prefix)
    OR instr(' ' || lower(c.name), ' ' || sqlc.arg(prefix)) > 0)
  AND c.address NOT IN (SELECT lower(a.email) FROM mail_accounts a WHERE a.workspace_id = sqlc.arg(workspace_id))
GROUP BY c.address
ORDER BY max(c.last_sent_at) <> '' DESC, last_at DESC, c.address
LIMIT sqlc.arg(row_limit);
