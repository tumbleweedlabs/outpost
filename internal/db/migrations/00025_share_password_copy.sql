-- +goose Up
ALTER TABLE share_links ADD COLUMN password_ciphertext TEXT;

-- +goose Down
ALTER TABLE share_links DROP COLUMN password_ciphertext;
