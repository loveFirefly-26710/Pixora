-- The encrypted copy is separate from the access verifier.
ALTER TABLE photo_shares ADD COLUMN pin_cipher TEXT;
DELETE FROM photo_shares WHERE stopped <> 0;
