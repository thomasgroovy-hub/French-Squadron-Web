import { getDatabasePool } from '../database.js';
import { formatDate } from './discord.js';

const STRIKE_TABLE = 'strikes';
const MAX_REASON_LENGTH = 1000;
const DISCORD_ID_PATTERN = /^\d{17,20}$/;

function isValidDiscordId(value) {
  return typeof value === 'string' && DISCORD_ID_PATTERN.test(value);
}

function normalizeReason(value) {
  return typeof value === 'string' ? value.trim().slice(0, MAX_REASON_LENGTH) : '';
}

function normalizeGuildId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return isValidDiscordId(id) ? id : null;
}

function normalizeGuildName(value) {
  return typeof value === 'string' ? value.trim().slice(0, 120) || null : null;
}

export async function fetchMemberSanctions(discordUserId, pool = getDatabasePool()) {
  if (!pool || !discordUserId) {
    return {
      strikes: [],
      cases: [],
      bans: [],
      totalCount: 0,
    };
  }

  const loadStrikes = async () => {
    try {
      const [strikeRows] = await pool.execute(
        `SELECT id, moderator_discord_id, raison, created_at
         FROM strikes
         WHERE discord_id = ?
         ORDER BY created_at DESC`,
        [discordUserId]
      );
      return strikeRows.map((row) => ({
        id: row.id,
        moderatorId: row.moderator_discord_id,
        reason: row.raison || 'Non renseignée',
        createdAt: row.created_at,
        formattedDate: formatDate(new Date(row.created_at)),
        timestamp: Math.floor(new Date(row.created_at).getTime() / 1000),
      }));
    } catch (error) {
      console.error(`[SanctionsService] Error querying strikes for ${discordUserId}:`, error.message);
      return [];
    }
  };

  const loadCases = async () => {
    try {
      const [caseRows] = await pool.execute(
        `SELECT id, type, moderator_discord_id, raison, created_at
         FROM moderation_cases
         WHERE discord_id = ?
         ORDER BY created_at DESC`,
        [discordUserId]
      );
      return caseRows.map((row) => ({
        id: row.id,
        type: row.type,
        moderatorId: row.moderator_discord_id,
        reason: row.raison || 'Non renseignée',
        createdAt: row.created_at,
        formattedDate: formatDate(new Date(row.created_at)),
        timestamp: Math.floor(new Date(row.created_at).getTime() / 1000),
      }));
    } catch {
      // If moderation_cases table does not exist or fails, safe fallback
      return [];
    }
  };

  const loadBans = async () => {
    try {
      const [banRows] = await pool.execute(
        `SELECT guild_id, guild_name, banned_at
         FROM moderation_bans
         WHERE discord_id = ?
         ORDER BY banned_at DESC`,
        [discordUserId]
      );
      return banRows.map((row) => ({
        guildId: row.guild_id,
        guildName: row.guild_name,
        bannedAt: row.banned_at,
        formattedDate: formatDate(new Date(row.banned_at)),
      }));
    } catch {
      // If moderation_bans table does not exist or fails, safe fallback
      return [];
    }
  };

  const [strikes, cases, bans] = await Promise.all([loadStrikes(), loadCases(), loadBans()]);

  return {
    strikes,
    cases,
    bans,
    totalCount: strikes.length + cases.length + bans.length,
  };
}

/**
 * The `strikes` table is shared with the Discord bot: both sides point at the
 * same main pool, so anything written here is visible to the bot's moderation
 * commands and its log channel on the next read. No replication step exists,
 * and none is needed.
 */
export async function createStrike(
  { discordUserId, moderatorId, reason, guildId, guildName },
  pool = getDatabasePool(),
) {
  if (!pool) return { ok: false, error: 'database-unavailable' };
  if (!isValidDiscordId(discordUserId)) return { ok: false, error: 'invalid-target' };
  if (!isValidDiscordId(moderatorId)) return { ok: false, error: 'invalid-moderator' };

  const cleanReason = normalizeReason(reason);
  if (!cleanReason) return { ok: false, error: 'empty-reason' };

  const cleanGuildId = normalizeGuildId(guildId);
  const cleanGuildName = normalizeGuildName(guildName);
  const columns = ['discord_id', 'moderator_discord_id', 'raison'];
  const values = [discordUserId, moderatorId, cleanReason];
  if (cleanGuildId) {
    columns.push('guild_id');
    values.push(cleanGuildId);
  }
  if (cleanGuildName) {
    columns.push('guild_name');
    values.push(cleanGuildName);
  }

  try {
    const [result] = await pool.execute(
      `INSERT INTO ${STRIKE_TABLE} (${columns.join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})`,
      values,
    );
    return { ok: true, id: result.insertId, guildId: cleanGuildId, guildName: cleanGuildName };
  } catch (error) {
    console.error('[SanctionsService] Error creating strike:', error.message);
    return { ok: false, error: 'insert-failed' };
  }
}

/**
 * Rewrites the reason of an existing strike. The original author is preserved
 * on purpose: an edited warning still belongs to the moderator who issued it.
 *
 * `discordUserId` scopes the write to one member. Without it, a staff member
 * could hand-edit the URL to touch a strike belonging to somebody else's file.
 *
 * The previous reason is read back so the audit log can show what changed
 * instead of only the new value. Existence is decided by that SELECT rather
 * than by `affectedRows`: MySQL reports *changed* rows for UPDATE, so saving a
 * reason unchanged would otherwise look like a missing strike.
 */
export async function updateStrikeReason(
  { strikeId, reason, discordUserId },
  pool = getDatabasePool(),
) {
  if (!pool) return { ok: false, error: 'database-unavailable' };

  const id = Number.parseInt(strikeId, 10);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'invalid-strike' };

  const cleanReason = normalizeReason(reason);
  if (!cleanReason) return { ok: false, error: 'empty-reason' };

  try {
    const [rows] = await pool.execute(
      `SELECT id, raison FROM ${STRIKE_TABLE} WHERE id = ?${discordUserId ? ' AND discord_id = ?' : ''}`,
      discordUserId ? [id, discordUserId] : [id],
    );
    const existing = rows[0];
    if (!existing) return { ok: false, error: 'not-found' };

    await pool.execute(
      `UPDATE ${STRIKE_TABLE} SET raison = ? WHERE id = ?${discordUserId ? ' AND discord_id = ?' : ''}`,
      discordUserId ? [cleanReason, id, discordUserId] : [cleanReason, id],
    );
    return { ok: true, id, previousReason: existing.raison, newReason: cleanReason };
  } catch (error) {
    console.error('[SanctionsService] Error updating strike:', error.message);
    return { ok: false, error: 'update-failed' };
  }
}

/**
 * Removes a strike. `discordUserId` scopes the delete to the member whose file
 * the action was performed from, and the reason is read first so the audit log
 * can record what was actually removed.
 */
export async function deleteStrike({ strikeId, discordUserId }, pool = getDatabasePool()) {
  if (!pool) return { ok: false, error: 'database-unavailable' };

  const id = Number.parseInt(strikeId, 10);
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: 'invalid-strike' };

  try {
    const [rows] = await pool.execute(
      `SELECT id, raison FROM ${STRIKE_TABLE} WHERE id = ?${discordUserId ? ' AND discord_id = ?' : ''}`,
      discordUserId ? [id, discordUserId] : [id],
    );
    const existing = rows[0];
    if (!existing) return { ok: false, error: 'not-found' };

    const [result] = await pool.execute(
      `DELETE FROM ${STRIKE_TABLE} WHERE id = ?${discordUserId ? ' AND discord_id = ?' : ''}`,
      discordUserId ? [id, discordUserId] : [id],
    );
    if (!result.affectedRows) return { ok: false, error: 'not-found' };
    return { ok: true, id, previousReason: existing.raison };
  } catch (error) {
    console.error('[SanctionsService] Error deleting strike:', error.message);
    return { ok: false, error: 'delete-failed' };
  }
}

export const STRIKE_ERROR_MESSAGES = Object.freeze({
  'database-unavailable': 'La base de données est indisponible.',
  'invalid-target': 'Identifiant de membre invalide.',
  'invalid-moderator': 'Identifiant de modérateur invalide.',
  'invalid-strike': 'Avertissement introuvable.',
  'empty-reason': 'La raison est obligatoire.',
  'not-found': 'Cet avertissement n’existe plus.',
  'insert-failed': 'Impossible d’enregistrer l’avertissement.',
  'update-failed': 'Impossible de modifier l’avertissement.',
  'delete-failed': 'Impossible de supprimer l’avertissement.',
});
