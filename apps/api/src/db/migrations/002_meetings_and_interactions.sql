-- Agenment Migration 002: Digital Employee Meetings & Peer Interactions (grounded in event_ledger)

CREATE TABLE IF NOT EXISTS employee_meetings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  floor_no INTEGER NOT NULL DEFAULT 5,
  host_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  participant_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  transcript_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  minutes_summary TEXT NOT NULL DEFAULT '',
  deliverable_id UUID REFERENCES deliverables(id) ON DELETE SET NULL,
  openmausbot_channel_id TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_employee_meetings_company_status
  ON employee_meetings (company_id, status, started_at DESC);

CREATE TABLE IF NOT EXISTS employee_interactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  from_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  to_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  interaction_type TEXT NOT NULL DEFAULT 'peer_chat' CHECK (interaction_type IN ('peer_chat', 'review_sync', 'handoff')),
  topic TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  reply TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_employee_interactions_company_status
  ON employee_interactions (company_id, status, created_at DESC);
