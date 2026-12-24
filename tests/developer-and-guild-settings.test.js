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

// Affectations nominatives par serveur (voir DEFAULT_BOT_SERVER_ADMIN_ASSIGNMENTS).
const SCOPED_ADMINS = [
  { userId: '731565402110558268', guildId: '1539059740154404884', guildName: 'Serveur X' },
  { userId: '943467729711661076', guildId: '1559596998032629911', guildName: 'Serveur Y' },
  { userId: '786612532617281606', guildId: '1539972273220489268', guildName: 'Serveur Z' },
  { userId: '591725448803909637', guildId: '1559594018201935894', guildName: 'Serveur DSM' },
];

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
    assert.doesNotMatch(html, /automatic_roblox_rename/, 'internal setting identifier never leaks into the page');
    assert.doesNotMatch(html, /bot-log-total|bot-total-count|bot-log-summary/, 'no entry counters in the page');
    assert.doesNotMatch(html, /bot-auto-rename-key/, 'no internal key badge in the page');
    assert.doesNotMatch(html, /<p class="eyebrow">/, 'no eyebrow above the page title');
    assert.doesNotMatch(html, /<div class="section-head">\s*<svg/, 'no decorative icon in the servers heading');
    assert.match(html, /class="btn btn-outline" type="submit"/, 'toolbar submit button is full-size');
    assert.match(html, /class="btn btn-outline" id="bot-log-refresh"/, 'toolbar refresh button is full-size');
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
      ok: true, guildId: GUILD_A, enabled: false,
    });

    const enabledA = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: { ...headers, 'x-csrf-token': session.csrf },
      body: JSON.stringify({ guildId: GUILD_A, enabled: true }),
    });
    assert.equal(enabledA.status, 200);
    const enabledAPayload = await enabledA.json();
    assert.deepEqual(enabledAPayload, {
      ok: true, guildId: GUILD_A, enabled: true,
    });
    assert.equal('settingKey' in enabledAPayload, false, 'API never exposes internal identifier');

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

    // A client-supplied key is ignored: the server always writes the known
    // setting and never lets the browser choose an internal identifier.
    const clientKey = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: { ...headers, 'x-csrf-token': session.csrf },
      body: JSON.stringify({ guildId: GUILD_A, settingKey: 'other_setting', enabled: false }),
    });
    assert.equal(clientKey.status, 200);
    assert.deepEqual(await clientKey.json(), { ok: true, guildId: GUILD_A, enabled: false });
    assert.equal(pool.settings.has(`${GUILD_A}:other_setting`), false);
    assert.equal(pool.settings.get(`${GUILD_A}:${AUTOMATIC_RENAME_KEY}`), '0');

    // Persists across a fresh createApp instance (simulates web restart).
    assert.equal(await getGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, { pool }), false);
    assert.equal(await getGuildSetting(GUILD_B, AUTOMATIC_RENAME_KEY, { pool }), false);
    const saved = await setGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, true, { pool });
    assert.equal(saved.enabled, true);
    assert.equal(await getGuildSetting(GUILD_A, AUTOMATIC_RENAME_KEY, { pool }), true);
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

const scopedGuilds = [
  ...SCOPED_ADMINS.map((admin) => ({ id: admin.guildId, name: admin.guildName, approximate_member_count: 10 })),
  { id: GUILD_A, name: 'Serveur A', approximate_member_count: 100 },
];

test('server-scoped admins only see and configure their assigned server', async () => {
  const pool = makePool();
  const fetchFn = makeFetch({ rolesByUser: {}, guilds: scopedGuilds });
  const app = await start({ pool, fetchFn });
  try {
    for (const admin of SCOPED_ADMINS) {
      const session = auth({ id: admin.userId, username: 'Admin serveur' });
      const jsonHeaders = { Cookie: session.cookie, Accept: 'application/json' };

      // The page and the server-list API only expose the assigned server.
      const page = await fetch(app.url('/administration/bot'), { headers: { Cookie: session.cookie } });
      assert.equal(page.status, 200, `${admin.userId} opens the bot admin page`);
      const html = await page.text();
      assert.match(html, new RegExp(admin.guildName));
      for (const other of SCOPED_ADMINS) {
        if (other.userId === admin.userId) continue;
        assert.doesNotMatch(html, new RegExp(other.guildName), `${admin.userId} must not see ${other.guildName}`);
      }
      assert.doesNotMatch(html, /data-scope="general"/, 'server-scoped admins do not get the general scope in the server list');
      assert.match(html, /Automatic Roblox Rename/);
      assert.doesNotMatch(html, /automatic_roblox_rename/);

      const servers = await fetch(app.url('/administration/bot/api/serveurs'), { headers: jsonHeaders });
      assert.equal(servers.status, 200);
      const serversPayload = await servers.json();
      assert.deepEqual(serversPayload.guilds.map((guild) => guild.id), [admin.guildId]);
      assert.equal(serversPayload.generalScope, null);

      // No global rights leak into other administration sections.
      for (const path of ['/administration/formulaires', '/members', '/reponses']) {
        const res = await fetch(app.url(path), { headers: { Cookie: session.cookie }, redirect: 'manual' });
        assert.equal(res.status, 403, `${admin.userId} stays denied on ${path}`);
      }

      // The assigned server can be read and configured.
      const readOwn = await fetch(app.url(`/administration/bot/api/parametres?serveur=${admin.guildId}`), { headers: jsonHeaders });
      assert.equal(readOwn.status, 200);
      assert.equal((await readOwn.json()).enabled, false);
      const ownLogs = await fetch(app.url(`/administration/bot/api/journaux?serveur=${admin.guildId}`), { headers: jsonHeaders });
      assert.equal(ownLogs.status, 200, `${admin.userId} reads logs of its own server`);
      const writeOwn = await fetch(app.url('/administration/bot/api/parametres'), {
        method: 'PUT',
        headers: {
          Cookie: session.cookie,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'x-csrf-token': session.csrf,
        },
        body: JSON.stringify({ guildId: admin.guildId, enabled: true }),
      });
      assert.equal(writeOwn.status, 200);
      assert.deepEqual(await writeOwn.json(), { ok: true, guildId: admin.guildId, enabled: true });

      // Other servers stay unreachable through every route and API.
      for (const other of SCOPED_ADMINS) {
        if (other.userId === admin.userId) continue;
        const readOther = await fetch(app.url(`/administration/bot/api/parametres?serveur=${other.guildId}`), { headers: jsonHeaders });
        assert.equal(readOther.status, 403, `${admin.userId} cannot read ${other.guildId}`);
        const settingKey = `${other.guildId}:${AUTOMATIC_RENAME_KEY}`;
        const before = pool.settings.get(settingKey);
        const writeOther = await fetch(app.url('/administration/bot/api/parametres'), {
          method: 'PUT',
          headers: {
            Cookie: session.cookie,
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'x-csrf-token': session.csrf,
          },
          body: JSON.stringify({ guildId: other.guildId, enabled: !(before === '1') }),
        });
        assert.equal(writeOther.status, 403, `${admin.userId} cannot write ${other.guildId}`);
        const otherPage = await fetch(app.url(`/administration/bot?serveur=${other.guildId}`), { headers: { Cookie: session.cookie } });
        assert.equal(otherPage.status, 403, `${admin.userId} cannot open ${other.guildId}`);
        const otherLogs = await fetch(app.url(`/administration/bot/api/journaux?serveur=${other.guildId}`), { headers: jsonHeaders });
        assert.equal(otherLogs.status, 404, `${admin.userId} cannot read logs of ${other.guildId}`);
        assert.equal(
          pool.settings.get(settingKey),
          before,
          `${admin.userId} must not modify ${other.guildId}`,
        );
      }

      // The general scope and unassigned servers are refused.
      const generalPage = await fetch(app.url('/administration/bot?serveur=general'), { headers: { Cookie: session.cookie } });
      assert.equal(generalPage.status, 403);
      const generalLogs = await fetch(app.url('/administration/bot/api/journaux?serveur=general'), { headers: jsonHeaders });
      assert.equal(generalLogs.status, 403);
      const unassigned = await fetch(app.url(`/administration/bot/api/parametres?serveur=${GUILD_A}`), { headers: jsonHeaders });
      assert.equal(unassigned.status, 403);
      const unassignedWrite = await fetch(app.url('/administration/bot/api/parametres'), {
        method: 'PUT',
        headers: {
          Cookie: session.cookie,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'x-csrf-token': session.csrf,
        },
        body: JSON.stringify({ guildId: GUILD_A, enabled: true }),
      });
      assert.equal(unassignedWrite.status, 403);

      // Spoofing another user ID through query/body/headers has no effect.
      const spoofTarget = SCOPED_ADMINS.find((entry) => entry.userId !== admin.userId);
      const spoofed = await fetch(
        app.url(`/administration/bot/api/parametres?serveur=${spoofTarget.guildId}&userId=${admin.userId}`),
        { headers: { ...jsonHeaders, 'x-discord-user-id': admin.userId } },
      );
      assert.equal(spoofed.status, 403);
    }

    for (const admin of SCOPED_ADMINS) {
      assert.equal(pool.settings.get(`${admin.guildId}:${AUTOMATIC_RENAME_KEY}`), '1', `${admin.guildId} saved`);
    }
    assert.equal(pool.settings.has(`${GUILD_A}:${AUTOMATIC_RENAME_KEY}`), false, 'unassigned guild never written');
  } finally {
    app.close();
    clearRevokedSessions();
  }
});

test('existing global bot administrators keep access to every server', async () => {
  const pool = makePool();
  const globalAdminId = '222222222222222222';
  const fetchFn = makeFetch({
    rolesByUser: { [globalAdminId]: [webConfig.botAdminRoleIds[0]] },
    guilds: scopedGuilds,
  });
  const app = await start({ pool, fetchFn });
  try {
    const session = auth({ id: globalAdminId, username: 'Admin global' });
    const jsonHeaders = { Cookie: session.cookie, Accept: 'application/json' };

    const servers = await fetch(app.url('/administration/bot/api/serveurs'), { headers: jsonHeaders });
    assert.equal(servers.status, 200);
    const payload = await servers.json();
    assert.deepEqual(
      payload.guilds.map((guild) => guild.id).sort(),
      scopedGuilds.map((guild) => guild.id).sort(),
    );
    assert.ok(payload.generalScope, 'global admin keeps the general scope');

    for (const guild of scopedGuilds) {
      const read = await fetch(app.url(`/administration/bot/api/parametres?serveur=${guild.id}`), { headers: jsonHeaders });
      assert.equal(read.status, 200, `global admin reads ${guild.id}`);
    }
    const write = await fetch(app.url('/administration/bot/api/parametres'), {
      method: 'PUT',
      headers: {
        Cookie: session.cookie,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-csrf-token': session.csrf,
      },
      body: JSON.stringify({ guildId: SCOPED_ADMINS[0].guildId, enabled: true }),
    });
    assert.equal(write.status, 200);
    assert.equal(pool.settings.get(`${SCOPED_ADMINS[0].guildId}:${AUTOMATIC_RENAME_KEY}`), '1');
  } finally {
    app.close();
    clearRevokedSessions();
  }
});
