-- Forms are listed by creator or status and ordered by their update,
-- publication or creation date; the cooldown check also reads the latest
-- publication per creator.
CREATE INDEX IF NOT EXISTS forms_creator_updated_idx ON forms (creator_discord_id, updated_at);
CREATE INDEX IF NOT EXISTS forms_creator_published_idx ON forms (creator_discord_id, published_at);
CREATE INDEX IF NOT EXISTS forms_status_published_idx ON forms (status, published_at);
DROP INDEX IF EXISTS forms_creator_idx ON forms;
DROP INDEX IF EXISTS forms_status_idx ON forms;

-- Pending/accepted duplicate checks and response submission look up one form
-- for one applicant by status. The existing (form_id, status) index remains
-- for the per-form counters.
CREATE INDEX IF NOT EXISTS form_responses_form_applicant_idx ON form_responses (form_id, applicant_discord_id, status);
