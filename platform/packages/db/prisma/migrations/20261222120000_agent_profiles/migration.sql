-- A unit can run more than one agent, each on its own channel (number) with its own settings and
-- playbook. "default" keeps every existing row working as the unit's main agent.
ALTER TABLE "channels" ADD COLUMN "agent_profile" TEXT NOT NULL DEFAULT 'default';

ALTER TABLE "agent_settings" ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'default';
DROP INDEX "agent_settings_unit_id_key";
CREATE UNIQUE INDEX "agent_settings_unit_id_profile_key" ON "agent_settings"("unit_id", "profile");

ALTER TABLE "sales_brain_versions" ADD COLUMN "profile" TEXT NOT NULL DEFAULT 'default';
DROP INDEX "sales_brain_versions_unit_id_version_key";
DROP INDEX "sales_brain_versions_unit_id_status_idx";
CREATE UNIQUE INDEX "sales_brain_versions_unit_id_profile_version_key" ON "sales_brain_versions"("unit_id", "profile", "version");
CREATE INDEX "sales_brain_versions_unit_id_profile_status_idx" ON "sales_brain_versions"("unit_id", "profile", "status");

-- Checkout link the closer agent sends when the lead decides to enroll
ALTER TABLE "offers" ADD COLUMN "payment_url" TEXT;
