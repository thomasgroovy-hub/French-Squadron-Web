import { getDatabasePool } from '../database.js';

/**
 * Paramètres par serveur partagés entre le site et le bot via la base MySQL
 * principale (`MYSQL_*`). Le bot lit exactement ces lignes à chaque arrivée de
 * membre, ce qui rend le réglage persistant au redémarrage et indépendant par
 * guilde.
 */
export const GUILD_SETTINGS_TABLE = 'guild_settings';
export const AUTOMATIC_RENAME_KEY = 'automatic_roblox_rename';
export const ALLOWED_GUILD_SETTING_KEYS = Object.freeze([AUTOMATIC_RENAME_KEY]);

const GUILD_ID_RE = /^\d{17,20}$/;
const tableReady = new WeakMap();

export function isValidGuildId(guildId) {
  return typeof guildId === 'string' && GUILD_ID_RE.test(guildId);
}

export function normalizeGuildSettingKey(key) {
  return typeof key === 'string' && ALLOWED_GUILD_SETTING_KEYS.includes(key) ? key : null;
}

export function enabledToDbValue(enabled) {
  return enabled ? '1' : '0';
}

export function dbValueToEnabled(value) {
  if (value === null || value === undefined) return false;
  return String(value) === '1' || value === 1 || value === true;
}

/**
 * Filet de sécurité : la migration `003_guild_settings.sql` crée la table, mais
 * le site et le bot créent aussi leurs tables au démarrage (`CREATE TABLE IF NOT
 * EXISTS`), donc un déploiement dans n'importe quel ordre reste fonctionnel.
 */
export async function ensureGuildSettingsTable(pool) {
  if (!pool || typeof pool.execute !== 'function') return false;
  let state = tableReady.get(pool);
  if (!state) {
    state = { ready: false, initialization: null };
    tableReady.set(pool, state);
  }
  if (state.ready) return true;
  if (state.initialization) return state.initialization;

  state.initialization = (async () => {
    try {
      await pool.execute(`
        CREATE TABLE IF NOT EXISTS ${GUILD_SETTINGS_TABLE} (
          guild_id VARCHAR(20) NOT NULL,
          setting_key VARCHAR(64) NOT NULL,
          setting_value VARCHAR(255) NOT NULL,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (guild_id, setting_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      state.ready = true;
      return true;
    } catch (error) {
      console.error('[GuildSettings] Unable to create settings table:', error.message);
      return false;
    } finally {
      state.initialization = null;
    }
  })();
  return state.initialization;
}

/** Reads one boolean setting. Returns `false` when unset; throws on DB failure. */
export async function getGuildSetting(guildId, key, { pool = getDatabasePool() } = {}) {
  if (!isValidGuildId(guildId) || !normalizeGuildSettingKey(key) || !pool) return false;
  await ensureGuildSettingsTable(pool);
  const [rows] = await pool.execute(
    `SELECT setting_value FROM ${GUILD_SETTINGS_TABLE} WHERE guild_id = ? AND setting_key = ? LIMIT 1`,
    [guildId, key],
  );
  return dbValueToEnabled(rows?.[0]?.setting_value);
}

/** Reads the same key for several guilds in one query; keyed by guild_id. */
export async function getGuildSettingsForGuilds(guildIds, key, { pool = getDatabasePool() } = {}) {
  const validIds = [...new Set((guildIds || []).filter(isValidGuildId))];
  const settings = new Map();
  if (!validIds.length || !normalizeGuildSettingKey(key) || !pool) return settings;
  await ensureGuildSettingsTable(pool);
  const placeholders = validIds.map(() => '?').join(', ');
  const [rows] = await pool.execute(
    `SELECT guild_id, setting_value FROM ${GUILD_SETTINGS_TABLE} WHERE setting_key = ? AND guild_id IN (${placeholders})`,
    [key, ...validIds],
  );
  for (const row of rows || []) {
    settings.set(String(row.guild_id), dbValueToEnabled(row.setting_value));
  }
  return settings;
}

/**
 * Persists a guild-scoped setting. Also keeps the legacy `nickname_sync_guilds`
 * table in sync so `/verification-check` enrollment and the website toggle agree.
 */
export async function setGuildSetting(guildId, key, enabled, { pool = getDatabasePool() } = {}) {
  if (!isValidGuildId(guildId) || !normalizeGuildSettingKey(key) || !pool) {
    throw new Error('Paramètre de serveur invalide.');
  }
  await ensureGuildSettingsTable(pool);
  await pool.execute(
    `INSERT INTO ${GUILD_SETTINGS_TABLE} (guild_id, setting_key, setting_value)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = CURRENT_TIMESTAMP`,
    [guildId, key, enabledToDbValue(enabled)],
  );

  // Miroir de l'ancienne table d'inscription utilisée par /verification-check :
  // un échec ici ne doit pas annuler l'enregistrement du réglage principal.
  try {
    if (key === AUTOMATIC_RENAME_KEY) {
      if (enabled) {
        await pool.execute('INSERT IGNORE INTO nickname_sync_guilds (guild_id) VALUES (?)', [guildId]);
      } else {
        await pool.execute('DELETE FROM nickname_sync_guilds WHERE guild_id = ?', [guildId]);
      }
    }
  } catch (error) {
    console.warn('[GuildSettings] Unable to sync legacy nickname_sync_guilds:', error.message);
  }

  return { guildId, settingKey: key, enabled: Boolean(enabled) };
}
