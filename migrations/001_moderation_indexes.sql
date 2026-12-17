-- Member histories and server-scoped moderation logs filter by one Discord or
-- guild id and order by the event date. Each composite covers its old
-- single-column index as a left prefix, so the redundant one is dropped.
CREATE INDEX IF NOT EXISTS strikes_discord_created_idx ON strikes (discord_id, created_at);
CREATE INDEX IF NOT EXISTS strikes_guild_created_idx ON strikes (guild_id, created_at);
DROP INDEX IF EXISTS strikes_discord_id_idx ON strikes;
DROP INDEX IF EXISTS strikes_guild_id_idx ON strikes;

CREATE INDEX IF NOT EXISTS moderation_cases_discord_created_idx ON moderation_cases (discord_id, created_at);
CREATE INDEX IF NOT EXISTS moderation_cases_guild_created_idx ON moderation_cases (guild_id, created_at);
DROP INDEX IF EXISTS moderation_cases_discord_id_idx ON moderation_cases;
DROP INDEX IF EXISTS moderation_cases_guild_id_idx ON moderation_cases;

-- moderation_bans has a composite primary key (discord_id, guild_id), so a
-- guild-scoped read could not use an index at all before this migration.
CREATE INDEX IF NOT EXISTS moderation_bans_discord_banned_idx ON moderation_bans (discord_id, banned_at);
CREATE INDEX IF NOT EXISTS moderation_bans_guild_banned_idx ON moderation_bans (guild_id, banned_at);
