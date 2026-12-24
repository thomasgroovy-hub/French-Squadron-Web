import './helpers/env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

import { createApp } from '../src/server.js';
import { webConfig } from '../src/config.js';
import { sealSession, unsealSession, clearRevokedSessions } from '../src/auth/session.js';
import { deriveCsrfToken } from '../src/security/csrf.js';
import { invalidateBotGuildCache } from '../src/services/discord.js';
import {
  AUTOMATIC_RENAME_KEY,
  getGuildSetting,
  setGuildSetting,
} from '../src/services/guild-settings.js';

const DEVELOPER_ID = '977224441828372540';
const ORDINARY_ID = '111111111111111111';
const GUILD_A = '1487258655840669807';
const GUILD_B = '1454217001626243288';

function auth(user) {
  const sealed = sealSession({ user, sid: crypto.randomBytes(16).toString('hex') }, webConfig.sessionSecret);
  return {
    cookie: `${webConfig.cookieName}=${sealed}`,
    csrf: deriveCsrfToken(unsealSession(sealed), webConfig.sessionSecret),
  };
}

function makeFetch({ rolesByUser = {}, guilds = [] } = {}) {
  return async (url) => {
    const target = String(url);
    if (target.includes('/users/@me/guilds')) {
      return { ok: true, status: 200, json: async () => guilds };
    }
    const memberMatch = target.match(/\/guilds\/[^/]+\/members\/(\d+)$/);
    if (memberMatch) {
      return { ok: true, status: 200, json: async () => ({ roles: rolesByUser[memberMatch[1]] || [] }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function makePool() {
  const settings = new Map();
  const statements = [];
  return {
    statements,
    settings,
    execute: async (sql, params = []) => {
      statements.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/^\s*CREATE TABLE/i.test(sql)) return [[]];
      if (/^\s*SELECT setting_value FROM guild_settings/i.test(sql)) {
        const [guildId, key] = params;
        const row = settings.get(`${guildId}:${key}`);
        return [row === undefined ? [] : [{ setting_value: row }]];
      }
      if (/^\s*SELECT guild_id, setting_value FROM guild_settings/i.test(sql)) {
        const [key, ...ids] = params;
        return [ids
          .filter((id) => settings.has(`${id}:${key}`))
          .map((id) => ({ guild_id: id, setting_value: settings.get(`${id}:${key}`) }))];
      }
      if (/^\s*INSERT INTO guild_settings/i.test(sql)) {
        const [guildId, key, value] = params;
        settings.set(`${guildId}:${key}`, value);
        return [{ affectedRows: 1 }];
      }
      if (/^\s*INSERT IGNORE INTO nickname_sync_guilds/i.test(sql)) return [{ affectedRows: 1 }];
      if (/^\s*DELETE FROM nickname_sync_guilds/i.test(sql)) return [{ affectedRows: 1 }];
      if (/^\s*SHOW COLUMNS/i.test(sql)) return [[]];
      return [[]];
    },
  };
}

async function start(options = {}) {
  invalidateBotGuildCache();
  const server = http.createServer(createApp(options));
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  return {
    server,
    url: (path) => `http://localhost:${port}${path}`,
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

const botGuilds = [
  { id: GUILD_A, name: 'Serveur A', approximate_member_count: 100 },
  { id: GUILD_B, name: 'Serveur B', approximate_member_count: 50 },
];

test('developer superuser accesses every protected page and API without any roles', async () => {
  const pool = makePool();
  const fetchFn = makeFetch({ rolesByUser: {}, guilds: botGuilds });
  const app = await start({ pool, fetchFn });
  try {
    const session = auth({ id: DEVELOPER_ID, username: 'Dev' });
    const paths = [
      '/administration/bot',
      '/administration/formulaires',
      '/candidatures',
      '/reponses',
      '/members',
      '/profile',
    ];
    for (const path of paths) {
      const res = await fetch(app.url(path), { headers: { Cookie: session.cookie }, redirect: 'manual' });
      assert.equal(res.status, 200, `developer can open ${path}`);
    }
    const html = await (await fetch(app.url('/administration/bot'), { headers: { Cookie: session.cookie } })).text();
    assert.match(html, /Automatic Roblox Rename/);
    assert.match(html, /Rename les nouveaux membres sur le serveur, propre au serveurs\./);
    assert.match(html, /role="switch"/);
  } finally {
    app.close();
    clearRevokedSessions();
  }
});

test('ordinary user and anonymous visitors remain restricted and cannot spoof a Discord ID', async () => {
  const pool = makePool();
  const fetchFn = makeFetch({ rolesByUser: {}, guilds: botGuilds });
  const app = await start({ pool, fetchFn });
  try {
    const anon = await fetch(app.url('/administration/bot'), { redirect: 'manual' });
    assert.equal(anon.status, 302);
    assert.match(anon.headers.get('location'), /\/auth\/discord/);

    const ordinary = auth({ id: ORDINARY_ID, username: 'Membre' });
    for (const path of ['/administration/bot', '/administration/formulaires', '/members']) {
      const res = await fetch(app.url(path), { headers: { Cookie: ordinary.cookie }, redirect: 'manual' });
      assert.equal(res.status, 403, `ordinary user is denied ${path}`);
    }

    // Attempt to spoof the developer ID via body / query / headers on an
    // authenticated ordinary session: the backend uses only req.session.user.id.
    const spoofed = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: {
        Cookie: ordinary.cookie,
        'Content-Type': 'application/json',
        'x-csrf-token': ordinary.csrf,
        'x-discord-user-id': DEVELOPER_ID,
      },
      body: JSON.stringify({ guildId: GUILD_A, userId: DEVELOPER_ID, discordUserId: DEVELOPER_ID, enabled: true }),
    });
    assert.equal(spoofed.status, 403);
    assert.equal(pool.settings.size, 0, 'no setting written by spoofed request');

    const spoofedGet = await fetch(
      app.url(`/administration/bot/api/parametres?serveur=${GUILD_A}&userId=${DEVELOPER_ID}`),
      { headers: { Cookie: ordinary.cookie, Accept: 'application/json', 'x-discord-user-id': DEVELOPER_ID } },
    );
    assert.equal(spoofedGet.status, 403);
    assert.equal(spoofedGet.headers.get('content-type').includes('application/json'), true);
  } finally {
    app.close();
    clearRevokedSessions();
  }
});

test('guild setting API is CSRF protected, guild-scoped, and independent per server', async () => {
  const pool = makePool();
  const fetchFn = makeFetch({ rolesByUser: {}, guilds: botGuilds });
  const app = await start({ pool, fetchFn });
  try {
    const session = auth({ id: DEVELOPER_ID, username: 'Dev' });
    const headers = { Cookie: session.cookie, 'Content-Type': 'application/json' };

    const missingCsrf = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers,
      body: JSON.stringify({ guildId: GUILD_A, enabled: true }),
    });
    assert.equal(missingCsrf.status, 403);

    const readInitial = await fetch(app.url(`/administration/bot/api/parametres?serveur=${GUILD_A}`), {
      headers: { Cookie: session.cookie, Accept: 'application/json' },
    });
    assert.equal(readInitial.status, 200);
    assert.deepEqual(await readInitial.json(), {
      ok: true, guildId: GUILD_A, settingKey: AUTOMATIC_RENAME_KEY, enabled: false,
    });

    const enabledA = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: { ...headers, 'x-csrf-token': session.csrf },
      body: JSON.stringify({ guildId: GUILD_A, settingKey: AUTOMATIC_RENAME_KEY, enabled: true }),
    });
    assert.equal(enabledA.status, 200);
    assert.deepEqual(await enabledA.json(), {
      ok: true, guildId: GUILD_A, settingKey: AUTOMATIC_RENAME_KEY, enabled: true,
    });

    const readB = await fetch(app.url(`/administration/bot/api/parametres?serveur=${GUILD_B}`), {
      headers: { Cookie: session.cookie, Accept: 'application/json' },
    });
    assert.equal((await readB.json()).enabled, false, 'guild B is unaffected');

    const readA = await fetch(app.url(`/administration/bot/api/parametres?serveur=${GUILD_A}`), {
      headers: { Cookie: session.cookie, Accept: 'application/json' },
    });
    assert.equal((await readA.json()).enabled, true, 'guild A persisted');

    const unknownGuild = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: { ...headers, 'x-csrf-token': session.csrf },
      body: JSON.stringify({ guildId: '999999999999999999', enabled: true }),
    });
    assert.equal(unknownGuild.status, 404);

    const unknownKey = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: { ...headers, 'x-csrf-token': session.csrf },
      body: JSON.stringify({ guildId: GUILD_A, settingKey: 'other_setting', enabled: true }),
    });
    assert.equal(unknownKey.status, 400);

    // Persists across a fresh createApp instance (simulates web restart).
    assert.equal(await getGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, { pool }), true);
    assert.equal(await getGuildSetting(GUILD_B, AUTOMATIC_RENAME_KEY, { pool }), false);
    const saved = await setGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, false, { pool });
    assert.equal(saved.enabled, false);
    assert.equal(await getGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, { pool }), false);
  } finally {
    app.close();
    clearRevokedSessions();
  }
});

test('settings API degrades gracefully when the database is unavailable', async () => {
  const failingPool = {
    execute: async (sql) => {
      if (/^\s*CREATE TABLE/i.test(sql)) return [[]];
      throw new Error('ECONNREFUSED');
    },
  };
  const fetchFn = makeFetch({ guilds: botGuilds });
  const app = await start({ pool: failingPool, fetchFn });
  try {
    const session = auth({ id: DEVELOPER_ID, username: 'Dev' });
    const read = await fetch(app.url(`/administration/bot/api/parametres?serveur=${GUILD_A}`), {
      headers: { Cookie: session.cookie, Accept: 'application/json' },
    });
    assert.equal(read.status, 503);
    assert.deepEqual(await read.json(), { ok: false, error: 'Impossible de charger le paramètre.' });

    const write = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: {
        Cookie: session.cookie,
        'Content-Type': 'application/json',
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ guildId: GUILD_A, enabled: true }),
    });
    assert.equal(write.status, 503);
    assert.deepEqual(await write.json(), { ok: false, error: 'Impossible d’enregistrer le paramètre.' });
  } finally {
    app.close();
    clearRevokedSessions();
  }
});
