-- +goose Up
CREATE TABLE address_books (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    UNIQUE (workspace_id, slug),
    UNIQUE (workspace_id, id)
);
CREATE TABLE contacts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    address_book_id TEXT NOT NULL,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    organization TEXT NOT NULL,
    card TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (workspace_id, address_book_id) REFERENCES address_books(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX contacts_first_name ON contacts(workspace_id, address_book_id, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, id);
CREATE INDEX contacts_last_name ON contacts(workspace_id, address_book_id, coalesce(nullif(last_name, ''), nullif(first_name, ''), organization) COLLATE NOCASE, coalesce(nullif(first_name, ''), nullif(last_name, ''), organization) COLLATE NOCASE, id);

-- +goose Down
DROP TABLE contacts;
DROP TABLE address_books;
