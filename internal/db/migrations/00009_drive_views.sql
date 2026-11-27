-- +goose Up
CREATE TABLE drive_stars (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE drive_folder_layouts (
    workspace_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    layout TEXT NOT NULL CHECK (layout IN ('list', 'grid')),
    PRIMARY KEY (workspace_id, item_id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES drive_items(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX drive_items_parent ON drive_items(workspace_id, parent_id);

-- +goose Down
DROP INDEX drive_items_parent;
DROP TABLE drive_folder_layouts;
DROP TABLE drive_stars;
