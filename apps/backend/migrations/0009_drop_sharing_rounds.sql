-- From SDK 1.0.0-alpha.5 the library chooses the version helpers keep
-- (`keepVersion`) from the sharing-round outcomes it records in its own state
-- store, and the share store no longer answers it. The outcomes 0004 recorded
-- for that answer have no reader left.
DROP TABLE sharing_rounds;
