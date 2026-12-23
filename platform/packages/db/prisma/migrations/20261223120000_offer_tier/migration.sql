-- Price table of an offer. "standard" is the full price and keeps every existing offer as it was;
-- "referral" is the price traded for referrals and "last_resort" the last price of a negotiation.
ALTER TABLE "offers" ADD COLUMN "tier" TEXT NOT NULL DEFAULT 'standard';
