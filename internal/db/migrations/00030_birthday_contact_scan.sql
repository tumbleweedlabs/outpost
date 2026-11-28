-- +goose Up
CREATE INDEX contacts_workspace_id_order ON contacts(workspace_id, id);

-- +goose Down
DROP INDEX contacts_workspace_id_order;
