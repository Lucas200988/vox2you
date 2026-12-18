#!/usr/bin/env bash
# Clears the CRM's lead data so the account starts from zero, after a fresh database backup.
#
#   sudo ./ops/reset-crm-data.sh --yes
#
# Removes: contacts, companies, conversations, messages, leads (facts, history, scores, tags,
# deals, payments), appointments, tasks, notes, follow-ups, campaign recipients, notifications,
# AI run history and evaluations, and the event/delivery logs that point at them.
# Keeps: users, units, settings, agent prompts and sales brain, calendars, pipelines, products,
# knowledge base, templates, campaigns, automations, integrations, channels (WhatsApp stays
# connected), datasets and the audit log.
#
# One transaction, no CASCADE: if any kept table still points at a cleared one, nothing is deleted.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "${1:-}" == "--yes" ]] || { echo "usage: $0 --yes   (apaga as conversas e os leads; faz backup antes)" >&2; exit 2; }
[[ -f .env ]] || { echo ".env not found" >&2; exit 1; }
# Same as deploy.sh: bash reads .env (inline "# ..." comments are dropped) and the exported values
# win over compose's own .env parsing, which would keep such a comment as the value.
set -a; . ./.env; set +a
COMPOSE=(docker compose -f docker-compose.prod.yml)

TABLES=(
  messages attachments conversations
  tool_calls evaluations feedbacks agent_runs
  lead_facts lead_stage_history lead_score_snapshots lead_tags payments deals
  appointments follow_ups tasks notes notifications campaign_recipients
  contact_tags contact_identities consents attributions conversion_events
  leads contacts companies
  domain_events automation_runs webhook_deliveries idempotency_keys
)
LIST=$(IFS=,; echo "${TABLES[*]}")
psql() { "${COMPOSE[@]}" exec -T postgres psql -U vox -d vox -v ON_ERROR_STOP=1 "$@"; }
count() { psql -tAc "SELECT 'conversas=' || (SELECT count(*) FROM conversations) || ' mensagens=' || (SELECT count(*) FROM messages) || ' leads=' || (SELECT count(*) FROM leads) || ' contatos=' || (SELECT count(*) FROM contacts) || ' agendamentos=' || (SELECT count(*) FROM appointments)"; }

echo "▶ antes: $(count)"
echo "▶ backup do banco"
"${COMPOSE[@]}" up -d postgres backup
"${COMPOSE[@]}" exec -T backup backup.sh
echo "▶ limpando: $LIST"
psql -c "BEGIN; TRUNCATE TABLE $LIST; COMMIT;"
echo "▶ depois: $(count)"
echo "✔ CRM zerado. Configurações, agente, agenda, produtos, conhecimento e WhatsApp foram mantidos."
