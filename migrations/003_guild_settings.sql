-- Paramètres par serveur partagés entre le site et le bot (base MySQL principale).
-- Clé utilisée par le site : 'automatic_roblox_rename' ('1' / '0').
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id VARCHAR(20) NOT NULL,
  setting_key VARCHAR(64) NOT NULL,
  setting_value VARCHAR(255) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (guild_id, setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
