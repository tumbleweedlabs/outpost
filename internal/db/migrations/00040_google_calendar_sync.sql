-- +goose Up
-- Google Calendar events exactly as the provider reported them. Google splits
-- one recurring series into a master event and its modified or cancelled
-- instances, while Outpost stores the whole series as one iCalendar object
-- (one dav_objects row). Keeping each piece lets an incremental change to a
-- single instance rebuild the shared object without fetching the series again.
CREATE TABLE google_calendar_items (
    collection_id TEXT NOT NULL REFERENCES dav_collections(id) ON DELETE CASCADE,
    google_id TEXT NOT NULL,
    ical_uid TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (collection_id, google_id)
);
CREATE INDEX google_calendar_items_uid ON google_calendar_items(collection_id, ical_uid);

-- +goose Down
DROP TABLE google_calendar_items;
