-- Contacts a CRM user marked as not commercial (CV, personal matter, another VOX2you unit, internal…):
-- the agent stays silent, campaigns skip them and their lead is archived out of the funnel.
ALTER TABLE "contacts" ADD COLUMN "non_commercial_reason" TEXT;
ALTER TABLE "contacts" ADD COLUMN "non_commercial_note" TEXT;
ALTER TABLE "contacts" ADD COLUMN "non_commercial_at" TIMESTAMPTZ;
