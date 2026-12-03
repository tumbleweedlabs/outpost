-- +goose Up
-- The Contacts list sorts by these keys. A key skips a leading [tag] or
-- (tag) and any punctuation, so "[UI test] Zed" sorts under Z, and the
-- column's NOCASE collation ignores case. They are plain SQL, so the
-- database stays readable without Outpost's own functions.
ALTER TABLE contacts ADD COLUMN sort_first TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(ltrim(CASE WHEN substr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), 1, 1) = '[' AND instr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), ']') > 0 THEN substr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), instr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), ']') + 1) WHEN substr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), 1, 1) = '(' AND instr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), ')') > 0 THEN substr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), instr(ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)), ')') + 1) ELSE ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)) END, ' !"#$%&''()*+,-./:;<=>?@[\]^_`{|}~“”‘’«»¡¿'), ''), ltrim(coalesce(nullif(first_name, ''), nullif(last_name, ''), organization)))) VIRTUAL;
ALTER TABLE contacts ADD COLUMN sort_last TEXT COLLATE NOCASE GENERATED ALWAYS AS (coalesce(nullif(ltrim(CASE WHEN substr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), 1, 1) = '[' AND instr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), ']') > 0 THEN substr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), instr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), ']') + 1) WHEN substr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), 1, 1) = '(' AND instr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), ')') > 0 THEN substr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), instr(ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)), ')') + 1) ELSE ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)) END, ' !"#$%&''()*+,-./:;<=>?@[\]^_`{|}~“”‘’«»¡¿'), ''), ltrim(coalesce(nullif(last_name, ''), nullif(first_name, ''), organization)))) VIRTUAL;
DROP INDEX contacts_first_name;
DROP INDEX contacts_last_name;
CREATE INDEX contacts_sort_first ON contacts(workspace_id, address_book_id, sort_first, sort_last, id);
CREATE INDEX contacts_sort_last ON contacts(workspace_id, address_book_id, sort_last, sort_first, id);

-- +goose Down
DROP INDEX contacts_sort_last;
DROP INDEX contacts_sort_first;
ALTER TABLE contacts DROP COLUMN sort_last;
ALTER TABLE contacts DROP COLUMN sort_first;
CREATE INDEX contacts_first_name ON contacts(workspace_id, address_book_id, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, id);
CREATE INDEX contacts_last_name ON contacts(workspace_id, address_book_id, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, id);
