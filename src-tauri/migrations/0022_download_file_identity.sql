-- File identity captured at completion so removing a record only deletes its own file.
ALTER TABLE downloads ADD COLUMN file_identity TEXT;
