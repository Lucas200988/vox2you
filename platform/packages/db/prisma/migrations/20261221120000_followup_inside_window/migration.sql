-- Follow-ups now run inside the 24h messaging window: a nudge a few hours after the lead goes quiet
-- and a closing message before the window ends. The gap between two follow-ups has to fit in it, so
-- the default drops from 20h to 6h and units still on the old default move with it.
ALTER TABLE "follow_up_policies" ALTER COLUMN "min_hours_between" SET DEFAULT 6;
UPDATE "follow_up_policies" SET "min_hours_between" = 6 WHERE "min_hours_between" = 20;
