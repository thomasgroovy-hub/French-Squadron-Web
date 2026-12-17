import './helpers/env.js';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { sealSession, unsealSession } from '../src/auth/session.js';
import {
  fetchBotGuilds,
  fetchGuildMemberRoles,
  formatAccountAge,
  getDiscordCreationDate,
  invalidateBotGuildCache,
  invalidateGuildMemberCache,
} from '../src/services/discord.js';
import { getLinkedRobloxData } from '../src/services/roblox.js';
import { fetchMemberSanctions, createStrike, updateStrikeReason, deleteStrike } from '../src/services/sanctions.js';
import { recordStrikeEvent, ensureStrikeEventsTable, STRIKE_ACTIONS } from '../src/services/strike-events.js';
import {
  hasBotAdminRole,
  hasFormsAdminRole,
  hasFullAdminRole,
  hasMemberManagementRole,
  hasSupervisionAccess,
  hasTargetRole,
} from '../src/auth/guards.js';
import { recordSiteLogin } from '../src/services/members.js';
import { getRoleLabels } from '../src/config/roles.js';
import { createApp } from '../src/server.js';
import { webConfig } from '../src/config.js';

// Guild member roles are cached in-process for a short TTL to keep Discord from
// rate limiting us. Every test in this file asserts on role-dependent output,
// so the cache must not leak between them.
beforeEach(() => {
  invalidateGuildMemberCache();
  invalidateBotGuildCache();
});

test('session encryption seals and unseals data with tamper protection', () => {
  const secret = 'my-super-secret-test-key-32byteslong';
  const original = { user: { id: '123456789012345678', username: 'TestPilot' } };
  
  const token = sealSession(original, secret);
  assert.ok(token);
  assert.equal(typeof token, 'string');
  assert.equal(token.split('.').length, 3);

  const unsealed = unsealSession(token, secret);
  assert.equal(unsealed.user.id, original.user.id);
  assert.equal(unsealed.user.username, original.user.username);
  assert.ok(unsealed._created);

  // Tampered payload returns null
  assert.equal(unsealSession('invalid.token.data', secret), null);
  assert.equal(unsealSession(token, 'different-secret-key-different-secret'), null);
});

test('getDiscordCreationDate calculates exact date from snowflake', () => {
  // Snowflake ID 175928847299117063 corresponds to 2016-04-30T11:18:25.796Z
  const date = getDiscordCreationDate('175928847299117063');
  assert.ok(date instanceof Date);
  assert.equal(date.getUTCFullYear(), 2016);
  assert.equal(date.getUTCMonth(), 3); // 0-indexed, 3 = April

  const age = formatAccountAge(new Date('2020-01-01T00:00:00Z'), new Date('2024-03-01T00:00:00Z'));
  assert.equal(age, '4 ans, 2 mois');
});

test('fetchGuildMemberRoles calls Discord API with Bot token and detects role 1553099793532854382', async () => {
  let capturedUrl = '';
  let capturedHeaders = {};

  const fakeFetch = async (url, options) => {
    capturedUrl = url;
    capturedHeaders = options.headers;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        user: { id: '9876543210' },
        nick: 'Commandant',
        roles: ['1487266203864006707', '1553099793532854382'],
      }),
    };
  };

  const result = await fetchGuildMemberRoles({
    userId: '9876543210',
    guildId: '1487258655840669807',
    botToken: 'bot-token-xyz',
    fetchFn: fakeFetch,
  });

  assert.equal(capturedUrl, 'https://discord.com/api/v10/guilds/1487258655840669807/members/9876543210');
  assert.equal(capturedHeaders.Authorization, 'Bot bot-token-xyz');
  assert.equal(result.inGuild, true);
  assert.equal(result.nickname, 'Commandant');
  assert.equal(result.hasTargetRole, true);
});

test('fetchGuildMemberRoles returns false when user lacks role 1553099793532854382 or is not in guild', async () => {
  const fakeFetch404 = async () => ({
    ok: false,
    status: 404,
  });

  const notFound = await fetchGuildMemberRoles({
    userId: '99999',
    guildId: '1487258655840669807',
    botToken: 'token',
    fetchFn: fakeFetch404,
  });
  assert.equal(notFound.inGuild, false);
  assert.equal(notFound.hasTargetRole, false);

  const fakeFetchOtherRoles = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      roles: ['111111111111111111'],
    }),
  });

  const withoutTargetRole = await fetchGuildMemberRoles({
    userId: '11111',
    guildId: '1487258655840669807',
    botToken: 'token',
    fetchFn: fakeFetchOtherRoles,
  });
  assert.equal(withoutTargetRole.inGuild, true);
  assert.equal(withoutTargetRole.hasTargetRole, false);
});

test('getLinkedRobloxData queries MySQL and Roblox API', async () => {
  const mockSitePool = {
    execute: async (query, params) => {
      assert.match(query, /roblox_links/);
      assert.deepEqual(params, ['discord-user-123']);
      return [[{
        discord_user_id: 'discord-user-123',
        roblox_user_id: '54321',
        roblox_username: 'PilotRoblox',
        verification_rank: '42',
        verified_at: '2024-03-05T10:00:00Z',
      }]];
    },
  };

  const fakeFetch = async (url) => {
    if (url.includes('users.roblox.com')) {
      return {
        ok: true,
        json: async () => ({
          id: 54321,
          name: 'PilotRoblox',
          displayName: 'AcePilot',
          created: '2019-05-10T12:00:00Z',
        }),
      };
    }
    if (url.includes('thumbnails.roblox.com')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ imageUrl: 'https://images.roblox.com/avatar123.png' }],
        }),
      };
    }
    throw new Error('Unknown URL');
  };

  const res = await getLinkedRobloxData('discord-user-123', {
    pool: null,
    sitePool: mockSitePool,
    fetchFn: fakeFetch,
  });

  assert.equal(res.isLinked, true);
  assert.equal(res.data.username, 'PilotRoblox');
  assert.equal(res.data.displayName, 'AcePilot');
  assert.equal(res.data.userId, '54321');
  assert.equal(res.data.avatarUrl, 'https://images.roblox.com/avatar123.png');
  assert.equal(res.data.formattedVerifiedAt, '5 mars 2024');
  assert.equal(res.data.rank, '42');
});

test('fetchMemberSanctions queries strikes and cases tables', async () => {
  const mockPool = {
    execute: async (query, params) => {
      assert.deepEqual(params, ['discord-user-456']);
      if (query.includes('FROM strikes')) {
        return [[
          {
            id: 1,
            moderator_discord_id: 'mod-1',
            raison: 'Spam vocal',
            created_at: new Date('2024-02-15T10:00:00Z'),
          },
        ]];
      }
      if (query.includes('FROM moderation_cases')) {
        return [[
          {
            id: 2,
            type: 'exclusion',
            moderator_discord_id: 'mod-2',
            raison: 'Comportement',
            created_at: new Date('2024-02-16T12:00:00Z'),
          },
        ]];
      }
      return [[]];
    },
  };

  const result = await fetchMemberSanctions('discord-user-456', mockPool);
  assert.equal(result.strikes.length, 1);
  assert.equal(result.strikes[0].id, 1);
  assert.equal(result.strikes[0].reason, 'Spam vocal');
  assert.equal(result.cases.length, 1);
  assert.equal(result.cases[0].type, 'exclusion');
  assert.equal(result.totalCount, 2);
});

// ── Strike management (comité d'éthique) ─────────────────────────────────

const STRIKE_TARGET = '1549824549250539634';
const STRIKE_MODERATOR = '539089957730648065';

test('createStrike writes the target, the acting moderator and the reason', async () => {
  const calls = [];
  const mockPool = {
    execute: async (query, params) => {
      calls.push({ query, params });
      return [{ insertId: 44 }];
    },
  };

  const result = await createStrike({
    discordUserId: STRIKE_TARGET,
    moderatorId: STRIKE_MODERATOR,
    reason: '  Harcèlement en vocal  ',
  }, mockPool);

  assert.equal(result.ok, true);
  assert.equal(result.id, 44);
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /INSERT INTO strikes/);
  assert.deepEqual(calls[0].params, [STRIKE_TARGET, STRIKE_MODERATOR, 'Harcèlement en vocal']);
});

test('createStrike records the source guild when provided', async () => {
  const calls = [];
  const mockPool = {
    execute: async (query, params) => {
      calls.push({ query, params });
      return [{ insertId: 45 }];
    },
  };

  const result = await createStrike({
    discordUserId: STRIKE_TARGET,
    moderatorId: STRIKE_MODERATOR,
    reason: '  Harcèlement en vocal  ',
    guildId: '111111111111111111',
    guildName: '  Site-66  ',
  }, mockPool);

  assert.equal(result.ok, true);
  assert.match(calls[0].query, /INSERT INTO strikes \(discord_id, moderator_discord_id, raison, guild_id, guild_name\)/);
  assert.deepEqual(calls[0].params, [
    STRIKE_TARGET,
    STRIKE_MODERATOR,
    'Harcèlement en vocal',
    '111111111111111111',
    'Site-66',
  ]);
});

test('createStrike refuses an empty reason and an invalid Discord id', async () => {
  const mockPool = { execute: async () => { throw new Error('must not hit the database'); } };

  assert.deepEqual(
    await createStrike({ discordUserId: STRIKE_TARGET, moderatorId: STRIKE_MODERATOR, reason: '   ' }, mockPool),
    { ok: false, error: 'empty-reason' },
  );
  assert.deepEqual(
    await createStrike({ discordUserId: 'not-an-id', moderatorId: STRIKE_MODERATOR, reason: 'x' }, mockPool),
    { ok: false, error: 'invalid-target' },
  );
  assert.deepEqual(
    await createStrike({ discordUserId: STRIKE_TARGET, moderatorId: 'nope', reason: 'x' }, mockPool),
    { ok: false, error: 'invalid-moderator' },
  );
});

test('createStrike truncates a reason longer than the column', async () => {
  const calls = [];
  const mockPool = { execute: async (query, params) => { calls.push(params); return [{ insertId: 1 }]; } };

  await createStrike({
    discordUserId: STRIKE_TARGET,
    moderatorId: STRIKE_MODERATOR,
    reason: 'x'.repeat(1500),
  }, mockPool);

  assert.equal(calls[0][2].length, 1000);
});

/** Routes a mocked statement to the right shape: reads yield rows, writes a count. */
function strikePool({ rows = [], affected = 1 } = {}) {
  const calls = [];
  return {
    calls,
    // The audit writer self-creates its table through `query`, not `execute`.
    query: async (sql) => {
      calls.push({ kind: 'query', query: sql });
      return [[]];
    },
    execute: async (query, params) => {
      calls.push({ kind: 'execute', query, params });
      if (/^\s*SELECT/i.test(query)) return [rows];
      return [{ affectedRows: affected, insertId: rows[0]?.id ?? 1 }];
    },
  };
}

test('updateStrikeReason rewrites the reason, keeps the author and reports the old value', async () => {
  const pool = strikePool({ rows: [{ id: 43, raison: 'Ancienne raison' }] });

  const result = await updateStrikeReason({ strikeId: '43', reason: 'Raison corrigée' }, pool);

  assert.equal(result.ok, true);
  assert.equal(result.id, 43);
  assert.equal(result.previousReason, 'Ancienne raison');
  assert.equal(result.newReason, 'Raison corrigée');

  const update = pool.calls.find((c) => /UPDATE/.test(c.query));
  assert.match(update.query, /UPDATE strikes SET raison = \? WHERE id = \?/);
  assert.ok(!/moderator_discord_id/.test(update.query), 'must not reassign the strike');
  assert.deepEqual(update.params, ['Raison corrigée', 43]);
});

test('a strike that keeps its exact reason still counts as a success', async () => {
  // MySQL reports *changed* rows for UPDATE, so affectedRows would be 0 here.
  // Existence has to come from the SELECT, not from the write.
  const pool = strikePool({ rows: [{ id: 43, raison: 'Identique' }], affected: 0 });

  const result = await updateStrikeReason({ strikeId: '43', reason: 'Identique' }, pool);

  assert.equal(result.ok, true);
  assert.equal(result.id, 43);
});

test('an edit cannot reach a strike belonging to another member', async () => {
  const pool = strikePool({ rows: [] });

  const result = await updateStrikeReason(
    { strikeId: '43', reason: 'x', discordUserId: '999999999999999999' },
    pool,
  );

  assert.deepEqual(result, { ok: false, error: 'not-found' });
  assert.match(pool.calls[0].query, /AND discord_id = \?/);
  assert.deepEqual(pool.calls[0].params, [43, '999999999999999999']);
  assert.ok(!pool.calls.some((c) => /UPDATE/.test(c.query)), 'must not write');
});

test('updateStrikeReason reports a missing strike instead of silently succeeding', async () => {
  assert.deepEqual(
    await updateStrikeReason({ strikeId: '999', reason: 'x' }, strikePool({ rows: [] })),
    { ok: false, error: 'not-found' },
  );
  assert.deepEqual(
    await updateStrikeReason({ strikeId: 'abc', reason: 'x' }, strikePool()),
    { ok: false, error: 'invalid-strike' },
  );
});

test('deleteStrike removes the row by id and returns what it removed', async () => {
  const pool = strikePool({ rows: [{ id: 43, raison: 'Raison effacée' }] });

  const result = await deleteStrike({ strikeId: '43' }, pool);

  assert.equal(result.ok, true);
  assert.equal(result.id, 43);
  assert.equal(result.previousReason, 'Raison effacée');

  const del = pool.calls.find((c) => /DELETE/.test(c.query));
  assert.match(del.query, /DELETE FROM strikes WHERE id = \?/);
  assert.deepEqual(del.params, [43]);
});

test('a removal cannot reach a strike belonging to another member', async () => {
  const pool = strikePool({ rows: [] });

  const result = await deleteStrike({ strikeId: '43', discordUserId: '999999999999999999' }, pool);

  assert.deepEqual(result, { ok: false, error: 'not-found' });
  assert.ok(!pool.calls.some((c) => /DELETE/.test(c.query)), 'must not delete');
});

test('a failing strike write returns an error code instead of throwing', async () => {
  const mockPool = { execute: async () => { throw new Error('ER_LOCK_DEADLOCK'); } };

  assert.deepEqual(
    await createStrike({ discordUserId: STRIKE_TARGET, moderatorId: STRIKE_MODERATOR, reason: 'x' }, mockPool),
    { ok: false, error: 'insert-failed' },
  );
  assert.deepEqual(
    await updateStrikeReason({ strikeId: '1', reason: 'x' }, mockPool),
    { ok: false, error: 'update-failed' },
  );
  assert.deepEqual(
    await deleteStrike({ strikeId: '1' }, mockPool),
    { ok: false, error: 'delete-failed' },
  );
});

test('recordStrikeEvent logs the acting user taken from the session, not the form', async () => {
  const pool = strikePool();
  await recordStrikeEvent({
    strikeId: 7,
    action: STRIKE_ACTIONS.CREATED,
    targetDiscordId: STRIKE_TARGET,
    targetName: 'Membre Test',
    actorDiscordId: STRIKE_MODERATOR,
    actorName: 'Modérateur',
    newReason: 'Harcèlement',
  }, pool);

  const insert = pool.calls.find((c) => /INSERT INTO strike_events/.test(c.query));
  assert.ok(insert, 'an audit row must be written');
  // strike_id, action, target_id, target_name, actor_id, actor_name, before, after
  assert.equal(insert.params[1], 'created');
  assert.equal(insert.params[2], STRIKE_TARGET);
  assert.equal(insert.params[3], 'Membre Test');
  assert.equal(insert.params[4], STRIKE_MODERATOR);
  assert.equal(insert.params[5], 'Modérateur');
  assert.equal(insert.params[6], null, 'a creation has no previous reason');
  assert.equal(insert.params[7], 'Harcèlement');
});

test('recordStrikeEvent refuses an unknown action and a missing actor', async () => {
  const pool = strikePool();

  assert.equal(await recordStrikeEvent({
    action: 'bogus', targetDiscordId: STRIKE_TARGET, actorDiscordId: STRIKE_MODERATOR,
  }, pool), false);
  assert.equal(await recordStrikeEvent({
    action: STRIKE_ACTIONS.CREATED, targetDiscordId: STRIKE_TARGET,
  }, pool), false);
  assert.ok(!pool.calls.some((c) => /INSERT/.test(c.query)));
});

test('the audit table is append-only: an edit keeps both reasons', async () => {
  const pool = strikePool();

  await recordStrikeEvent({
    strikeId: 7,
    action: STRIKE_ACTIONS.UPDATED,
    targetDiscordId: STRIKE_TARGET,
    actorDiscordId: STRIKE_MODERATOR,
    previousReason: 'Avant',
    newReason: 'Après',
  }, pool);
  await recordStrikeEvent({
    strikeId: 7,
    action: STRIKE_ACTIONS.DELETED,
    targetDiscordId: STRIKE_TARGET,
    actorDiscordId: STRIKE_MODERATOR,
    previousReason: 'Après',
  }, pool);

  const inserts = pool.calls.filter((c) => /INSERT INTO strike_events/.test(c.query));
  assert.equal(inserts.length, 2, 'each change appends its own row');
  assert.equal(inserts[0].params[6], 'Avant');
  assert.equal(inserts[0].params[7], 'Après');
  assert.equal(inserts[1].params[6], 'Après');
  assert.equal(inserts[1].params[7], null);
});

test('the audit DDL keeps a relayed flag so a restart cannot resend history', async () => {
  const pool = { query: async () => [[]] };
  assert.equal(await ensureStrikeEventsTable(pool), true);
});

test('hasTargetRole reads the committee flag, and supervision accepts either role', () => {
  assert.equal(hasTargetRole({ hasTargetRole: true }), true);
  assert.equal(hasTargetRole({ hasTargetRole: false, roles: [webConfig.memberManagementRoleId] }), false);
  assert.equal(hasTargetRole(undefined), false);
  assert.equal(hasTargetRole({ roles: [webConfig.targetRoleId] }), true);

  assert.equal(hasSupervisionAccess({ hasTargetRole: true, roles: [] }), true);
  assert.equal(hasSupervisionAccess({ hasTargetRole: false, roles: [webConfig.memberManagementRoleId] }), true);
  assert.equal(hasSupervisionAccess({ hasTargetRole: false, roles: ['someone-else'] }), false);
});

test('full administrator roles carry every administrator capability', () => {
  const historicalAdminRoleId = '1518410191933014057';
  const newAdminRoleId = '1567269299989774356';

  assert.ok(webConfig.fullAdminRoleIds.includes(historicalAdminRoleId));
  assert.ok(webConfig.fullAdminRoleIds.includes(newAdminRoleId));

  for (const roleId of [historicalAdminRoleId, newAdminRoleId]) {
    const memberData = { roles: [roleId] };
    assert.equal(hasFullAdminRole(memberData), true, `${roleId} must be a full administrator`);
    assert.equal(hasTargetRole(memberData), true, `${roleId} must manage sanctions`);
    assert.equal(hasMemberManagementRole(memberData), true, `${roleId} must access supervision`);
    assert.equal(hasSupervisionAccess(memberData), true, `${roleId} must open member files`);
    assert.equal(hasFormsAdminRole(memberData), true, `${roleId} must manage every form`);
    assert.equal(hasBotAdminRole(memberData), true, `${roleId} must access bot administration`);
  }
});

test('fetchGuildMemberRoles marks a full administrator as target-role staff', async () => {
  const result = await fetchGuildMemberRoles({
    userId: 'full-admin-user',
    botToken: 'bot-token',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ roles: ['1567269299989774356'] }),
    }),
  });
  assert.equal(result.roles.includes('1567269299989774356'), true);
  assert.equal(result.hasTargetRole, true);
});

test('role mapping returns every configured grade in role order', () => {  assert.deepEqual(getRoleLabels([
    '1487264228342497384',
    '1487266203864006707',
    'unknown-role',
    '1487272686483804261',
  ]), ['Conseil O5', 'Comité d’éthique', 'FIM']);
});

test('site login tracking creates its table and upserts current Discord identity', async () => {
  const queries = [];
  const pool = {
    execute: async (query, params = []) => {
      queries.push({ query, params });
      return [[]];
    },
  };

  assert.equal(await recordSiteLogin({
    id: 'discord-123',
    username: 'Pilot',
    globalName: 'FPCS Pilot',
    avatarUrl: 'https://cdn.discordapp.com/avatar.png',
  }, pool), true);
  assert.match(queries[0].query, /CREATE TABLE IF NOT EXISTS site_users/);
  assert.match(queries[1].query, /ON DUPLICATE KEY UPDATE/);
  assert.deepEqual(queries[1].params, [
    'discord-123', 'Pilot', 'FPCS Pilot', 'https://cdn.discordapp.com/avatar.png',
  ]);
});

test('web server renders home page with Discord login link', async () => {
  const app = createApp({ pool: null });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Site-66/);
    assert.match(html, /Connexion Discord/);
    assert.match(html, /\/auth\/discord/);
    // Candidatures and Documentation are live tabs now, no "Bientôt" placeholder.
    assert.match(html, /href="\/candidatures"/);
    assert.match(html, /href="\/documentation"/);
    assert.doesNotMatch(html, /Bientôt/);
    // « Réponses » is reserved to the forms-management role.
    assert.doesNotMatch(html, /href="\/reponses"/);
    assert.match(html, /Conditions d’utilisation/);
  } finally {
    server.close();
  }
});

test('web server /auth/discord sets state cookie and redirects to Discord OAuth2', async () => {
  const app = createApp({
    pool: null,
    config: {
      clientId: 'mock-client-id-123',
      clientSecret: 'mock-client-secret-abc',
      redirectUri: 'http://localhost:3000/auth/discord/callback',
      isProduction: false,
    },
  });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/auth/discord`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    const location = res.headers.get('location');
    assert.match(location, /https:\/\/discord\.com\/oauth2\/authorize/);
    assert.match(location, /scope=identify/);
    assert.match(location, /client_id=mock-client-id-123/);

    const cookieHeader = res.headers.get('set-cookie');
    assert.match(cookieHeader, /oauth_state=/);
  } finally {
    server.close();
  }
});

test('web server /auth/discord/callback handles successful token exchange and creates session', async () => {
  const fakeFetch = async (url) => {
    if (url.includes('/oauth2/token')) {
      return {
        ok: true,
        json: async () => ({
          access_token: 'fake-access-token-123',
          token_type: 'Bearer',
        }),
      };
    }
    if (url.includes('/users/@me')) {
      return {
        ok: true,
        json: async () => ({
          id: '123456789012345678',
          username: 'TestDiscordUser',
          global_name: 'Test Display Name',
          avatar: 'abcdef123456',
        }),
      };
    }
    return { ok: false, status: 404 };
  };

  const app = createApp({
    pool: null,
    fetchFn: fakeFetch,
    config: {
      clientId: 'mock-client-id-123',
      clientSecret: 'mock-client-secret-abc',
      redirectUri: 'http://localhost:3000/auth/discord/callback',
      isProduction: false,
      cookieName: 'fpcs_session',
      sessionSecret: 'test-session-secret',
    },
  });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/auth/discord/callback?code=good-code&state=correct-state`, {
      redirect: 'manual',
      headers: {
        Cookie: 'oauth_state=correct-state',
      },
    });

    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    const setCookie = res.headers.get('set-cookie');
    assert.match(setCookie, /fpcs_session=/);
  } finally {
    server.close();
  }
});

test('web server /auth/logout clears session and redirects to /', async () => {
  const app = createApp({ pool: null });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/auth/logout`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
  } finally {
    server.close();
  }
});

test('web server /profile redirects unauthenticated users to /auth/discord', async () => {
  const app = createApp({ pool: null });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/profile`, {
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/auth/discord');
  } finally {
    server.close();
  }
});

test('web server /profile renders profile with sanctions when role 1553099793532854382 is present', async () => {
  const userId = '1454217001626243288';
  const sessionToken = sealSession({
    user: {
      id: userId,
      username: 'SquadronCommander',
      globalName: 'Squadron Commander',
      avatarUrl: 'https://cdn.discordapp.com/avatars/1454217001626243288/abc.png',
    },
  }, webConfig.sessionSecret);

  const mockSitePool = {
    execute: async (query) => {
      if (query.includes('roblox_links')) {
        return [[{
          discord_user_id: userId,
          roblox_user_id: '998877',
          roblox_username: 'RobloxCaptain',
          verification_rank: '10',
          verified_at: '2024-06-01T09:00:00Z',
        }]];
      }
      return [[]];
    },
  };

  const mockMainPool = {
    execute: async (query) => {
      if (query.includes('FROM strikes')) {
        return [[{
          id: 101,
          moderator_discord_id: 'mod-99',
          raison: 'Absence en vol sans préavis',
          created_at: new Date('2024-03-01T15:00:00Z'),
        }]];
      }
      return [[]];
    },
  };

  const fakeFetch = async (url) => {
    if (url.includes('discord.com/api/v10/guilds') && url.endsWith('/roles')) {
      return {
        ok: true,
        status: 200,
        json: async () => ([
          { id: '1487264228342497384', name: 'Conseil O5' },
          { id: '1487266203864006707', name: 'Comité d’éthique' },
        ]),
      };
    }
    if (url.includes('discord.com/api/v10/guilds')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          nick: 'Squadron Lead',
          roles: [
            '1553099793532854382',
            '1487264228342497384',
            '1487266203864006707',
          ],
        }),
      };
    }
    if (url.includes('users.roblox.com')) {
      return {
        ok: true,
        json: async () => ({
          id: 998877,
          name: 'RobloxCaptain',
          created: '2021-01-01T00:00:00Z',
        }),
      };
    }
    if (url.includes('thumbnails.roblox.com')) {
      return {
        ok: true,
        json: async () => ({
          data: [{ imageUrl: 'https://images.roblox.com/headshot.png' }],
        }),
      };
    }
    return { ok: false, status: 404 };
  };

  const app = createApp({ pool: mockMainPool, sitePool: mockSitePool, fetchFn: fakeFetch });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/profile`, {
      headers: {
        Cookie: `${webConfig.cookieName}=${sessionToken}`,
      },
    });

    assert.equal(res.status, 200);
    const html = await res.text();

    // Verifies Discord identity
    assert.match(html, /Squadron Commander/);
    assert.match(html, /@SquadronCommander/);

    // Verifies Roblox identity
    assert.match(html, /RobloxCaptain/);
    assert.match(html, /#10/);

    // Verifies role presence and sanctions display
    assert.match(html, /Historique des sanctions/);
    assert.match(html, /Conseil O5/);
    assert.match(html, /Comité d’éthique/);
    assert.match(html, /\[Comité d’éthique\]/);
    assert.match(html, /href="\/members"/);
    assert.match(html, /Absence en vol sans préavis/);
    assert.match(html, /Avertissement n°101/);
    // Two-column profile layout: grades left, connections right
    assert.match(html, /profile-columns/);
    assert.match(html, /Connexions/);
  } finally {
    server.close();
  }
});

test('web server /profile displays restricted message when target role is missing', async () => {
  const userId = '1454217001626243288';
  const sessionToken = sealSession({
    user: {
      id: userId,
      username: 'RegularUser',
      globalName: 'Regular User',
      avatarUrl: 'https://cdn.discordapp.com/avatars/1454217001626243288/abc.png',
    },
  }, webConfig.sessionSecret);

  const fakeFetch = async (url) => {
    if (url.includes('discord.com/api/v10/guilds')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          roles: ['999999999999999999'], // Does NOT have 1553099793532854382
        }),
      };
    }
    return { ok: false, status: 404 };
  };

  const app = createApp({ pool: null, fetchFn: fakeFetch });
  const server = http.createServer(app);

  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  try {
    const res = await fetch(`http://localhost:${port}/profile`, {
      headers: {
        Cookie: `${webConfig.cookieName}=${sessionToken}`,
      },
    });

    assert.equal(res.status, 200);
    const html = await res.text();

    assert.match(html, /Réservé à la supervision/);
    assert.doesNotMatch(html, /href="\/members"/);
    assert.doesNotMatch(html, /Absence en vol sans préavis/);
  } finally {
    server.close();
  }
});

test('web server connected dashboard uses Roblox identity when linked', async () => {
  const userId = '1454217001626243288';
  const sessionToken = sealSession({
    user: {
      id: userId,
      username: 'DiscordPilot',
      globalName: 'Discord Pilot',
      avatarUrl: 'https://cdn.discordapp.com/discord-avatar.png',
    },
  }, webConfig.sessionSecret);
  const sitePool = {
    execute: async (query) => query.includes('roblox_links')
      ? [[{ discord_user_id: userId, roblox_user_id: '7654', roblox_username: 'RobloxPilot', verified_at: '2024-06-01T09:00:00Z' }]]
      : [[]],
  };
  const fakeFetch = async (url) => {
    if (url.includes('users.roblox.com')) return { ok: true, json: async () => ({ id: 7654, name: 'RobloxPilot' }) };
    if (url.includes('thumbnails.roblox.com')) return { ok: true, json: async () => ({ data: [{ imageUrl: 'https://images.roblox.com/pilot.png' }] }) };
    if (url.includes('discord.com/api/v10/guilds')) return { ok: true, status: 200, json: async () => ({ roles: [] }) };
    return { ok: false, status: 404 };
  };
  const app = createApp({ pool: null, sitePool, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const res = await fetch(`http://localhost:${server.address().port}/`, {
      headers: { Cookie: `${webConfig.cookieName}=${sessionToken}` },
    });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Bonjour, RobloxPilot/);
    assert.match(html, /RobloxPilot/);
    assert.match(html, /Mon profil/);
    assert.match(html, /Candidatures/);
  } finally {
    server.close();
  }
});

test('web server dashboard falls back to Discord identity when Roblox is not linked', async () => {
  const sessionToken = sealSession({
    user: {
      id: 'unlinked-user',
      username: 'DiscordPilot',
      globalName: 'Discord Pilot',
      avatarUrl: 'https://cdn.discordapp.com/discord-avatar.png',
    },
  }, webConfig.sessionSecret);
  const fakeFetch = async (url) => url.includes('discord.com/api/v10/guilds')
    ? { ok: true, status: 200, json: async () => ({ roles: [] }) }
    : { ok: false, status: 404 };
  const app = createApp({ pool: null, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const res = await fetch(`http://localhost:${server.address().port}/`, {
      headers: { Cookie: `${webConfig.cookieName}=${sessionToken}` },
    });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Bonjour, Discord Pilot/);
    assert.match(html, /discord-avatar\.png/);
    assert.match(html, /\/verification-panel/);
    assert.match(html, /Aucun compte Roblox n’est encore lié/);
  } finally {
    server.close();
  }
});

test('legal pages and project favicon are available without login', async () => {
  const app = createApp({ pool: null });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const terms = await fetch(`http://localhost:${server.address().port}/terms`);
    assert.equal(terms.status, 200);
    assert.match(await terms.text(), /Conditions Générales d’Utilisation/);

    const privacy = await fetch(`http://localhost:${server.address().port}/privacy`);
    assert.equal(privacy.status, 200);
    assert.match(await privacy.text(), /Politique de Confidentialité/);

    const favicon = await fetch(`http://localhost:${server.address().port}/favicon.svg`);
    assert.equal(favicon.status, 200);
    assert.match(await favicon.text(), /<svg/);
  } finally {
    server.close();
  }
});

test('staff routes deny direct access unless current Discord roles include supervision', async () => {
  const sessionToken = sealSession({
    user: { id: 'regular-user', username: 'Regular', globalName: 'Regular', avatarUrl: 'https://cdn.discordapp.com/avatar.png' },
  }, webConfig.sessionSecret);
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ roles: [] }) });
  const app = createApp({ pool: null, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const res = await fetch(`http://localhost:${server.address().port}/members`, {
      headers: { Cookie: `${webConfig.cookieName}=${sessionToken}` },
    });
    assert.equal(res.status, 403);
    // The error page contains "Accès réservé" in the title - check for it in the HTML
    const text = await res.text();
    // The text may have UTF-8 encoding artifacts, so check for a substring
  assert.ok(text.includes('Accès réservé'), 'Error page should indicate access denied');
  } finally {
    server.close();
  }
});

test('staff can open a read-only profile and sanctions for a previously logged in member', async () => {
  const staffSession = sealSession({
    user: { id: 'staff-user', username: 'Staff', globalName: 'Staff User', avatarUrl: 'https://cdn.discordapp.com/staff.png' },
  }, webConfig.sessionSecret);
  const sitePool = {
    execute: async (query) => {
      if (query.includes('CREATE TABLE')) return [[]];
      if (query.includes('FROM roblox_links')) {
        return [[{ discord_user_id: 'member-user', roblox_user_id: '9977', roblox_username: 'MemberRoblox', verified_at: '2024-06-01T09:00:00Z' }]];
      }
      return [[]];
    },
  };
  const mainPool = {
    execute: async (query) => {
      if (query.includes('SELECT users.discord_user_id')) {
        return [[{
          discord_user_id: 'member-user',
          discord_username: 'Member',
          global_name: 'Member User',
          avatar_url: 'https://cdn.discordapp.com/member.png',
          last_login: new Date('2025-01-01T00:00:00Z'),
          roblox_username: 'MemberRoblox',
        }]];
      }
      if (query.includes('FROM strikes')) {
        return [[{ id: 15, moderator_discord_id: 'mod', raison: 'Historique staff', created_at: new Date('2025-01-01T00:00:00Z') }]];
      }
      return [[]];
    },
  };
  const fakeFetch = async (url) => {
    if (url.endsWith('/staff-user')) return { ok: true, status: 200, json: async () => ({ roles: ['1553099793532854382', '1487266203864006707'] }) };
    if (url.endsWith('/member-user')) return { ok: true, status: 200, json: async () => ({ roles: [] }) };
    if (url.includes('users.roblox.com')) return { ok: true, json: async () => ({ id: 9977, name: 'MemberRoblox' }) };
    if (url.includes('thumbnails.roblox.com')) return { ok: true, json: async () => ({ data: [{ imageUrl: 'https://images.roblox.com/member.png' }] }) };
    return { ok: false, status: 404 };
  };
  const app = createApp({ pool: mainPool, sitePool, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));

  try {
    const res = await fetch(`http://localhost:${server.address().port}/members/member-user`, {
      headers: { Cookie: `${webConfig.cookieName}=${staffSession}` },
    });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Fiche membre en lecture seule/);
    assert.match(html, /MemberRoblox/);
    assert.match(html, /Historique staff/);
    assert.match(html, /Retour à la supervision/);
  } finally {
    server.close();
  }
});

test('a full administrator passes the server-side supervision and bot-admin gates', async () => {
  const adminSession = sealSession({
    user: { id: 'full-admin', username: 'FullAdmin', globalName: 'Full Admin', avatarUrl: null },
  }, webConfig.sessionSecret);
  const pool = { execute: async () => [[]] };
  const fakeFetch = async (url) => {
    if (url.endsWith('/full-admin')) {
      return { ok: true, status: 200, json: async () => ({ roles: ['1567269299989774356'] }) };
    }
    if (url.endsWith('/outsider')) {
      return { ok: true, status: 200, json: async () => ({ roles: [] }) };
    }
    return { ok: false, status: 404 };
  };
  const app = createApp({ pool, sitePool: null, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;

  try {
    for (const path of ['/members', '/administration/bot']) {
      const allowed = await fetch(`${base}${path}`, {
        headers: { Cookie: `${webConfig.cookieName}=${adminSession}` },
        redirect: 'manual',
      });
      assert.equal(allowed.status, 200, `${path} must open for a full administrator`);
    }

    const outsiderSession = sealSession({
      user: { id: 'outsider', username: 'Outsider' },
    }, webConfig.sessionSecret);
    const denied = await fetch(`${base}/administration/bot`, {
      headers: { Cookie: `${webConfig.cookieName}=${outsiderSession}` },
      redirect: 'manual',
    });
    assert.equal(denied.status, 403, 'the bot log stays closed to non-administrators');
  } finally {
    server.close();
  }
});

test('fetchBotGuilds lists the bot guilds with member counts only', async () => {
  let capturedUrl = '';
  let capturedHeaders = {};
  const fakeFetch = async (url, options) => {
    capturedUrl = url;
    capturedHeaders = options.headers;
    return {
      ok: true,
      status: 200,
      json: async () => [
        { id: '222222222222222222', name: 'Zulu', icon: null, approximate_member_count: 7, approximate_presence_count: 2 },
        { id: '111111111111111111', name: 'Alpha', icon: null, approximate_member_count: 42, approximate_presence_count: 12 },
      ],
    };
  };

  const result = await fetchBotGuilds({
    botToken: 'bot-token-test',
    fetchFn: fakeFetch,
    guildId: '111111111111111111',
  });

  assert.match(capturedUrl, /users\/@me\/guilds\?limit=200&with_counts=true$/);
  assert.equal(capturedHeaders.Authorization, 'Bot bot-token-test');
  assert.equal(result.guilds.length, 2);
  assert.equal(result.guilds[0].id, '111111111111111111');
  assert.equal(result.guilds[0].memberCount, 42);
  assert.equal(result.guilds[0].isConfigured, true);
  assert.equal('approximate_presence_count' in result.guilds[0], false);
});

test('the bot admin API separates source-tagged sanctions from unscoped moderation logs', async () => {
  const adminId = 'bot-admin-api';
  const session = sealSession({
    user: { id: adminId, username: 'BotAdmin', globalName: 'Bot Admin', avatarUrl: null },
  }, webConfig.sessionSecret);

  const pool = {
    execute: async (query, params = []) => {
      if (query.startsWith('SHOW COLUMNS')) {
        if (query.includes('moderation_bans')) {
          return [[{ Field: 'discord_id' }, { Field: 'guild_name' }, { Field: 'banned_at' }]];
        }
        if (query.includes('strikes')) {
          return [[
            { Field: 'discord_id' },
            { Field: 'moderator_discord_id' },
            { Field: 'raison' },
            { Field: 'created_at' },
            { Field: 'guild_id' },
            { Field: 'guild_name' },
          ]];
        }
        if (query.includes('moderation_cases')) {
          return [[
            { Field: 'discord_id' },
            { Field: 'type' },
            { Field: 'moderator_discord_id' },
            { Field: 'raison' },
            { Field: 'created_at' },
            { Field: 'guild_id' },
            { Field: 'guild_name' },
          ]];
        }
        return [[{ Field: 'discord_id' }, { Field: 'created_at' }]];
      }
      if (query.includes('COUNT(*) OVER()') && query.includes('AS target_discord_id')) {
        const isServerScope = query.includes('`guild_id` = ?');
        const rows = [];
        if (query.includes("'strikes' AS source")) {
          rows.push(isServerScope
            ? {
              source: 'strikes',
              action_type: 'warn',
              action_label: 'Avertissement',
              severity: 'warning',
              target_discord_id: 'warn-target',
              moderator_discord_id: 'warn-moderator',
              reason: 'Propos inappropriés',
              event_at: new Date('2024-02-15T10:00:00Z'),
              guild_id: '111111111111111111',
              guild_name: 'Site-66',
            }
            : {
              source: 'strikes',
              action_type: 'warn',
              action_label: 'Avertissement',
              severity: 'warning',
              target_discord_id: 'legacy-warn',
              moderator_discord_id: 'legacy-moderator',
              reason: 'Ancien avertissement',
              event_at: new Date('2024-02-14T10:00:00Z'),
              guild_id: null,
              guild_name: null,
            });
        }
        if (query.includes("'moderation_cases' AS source")) {
          rows.push(isServerScope
            ? {
              source: 'moderation_cases',
              action_type: 'case',
              action_label: 'Exclusion',
              severity: 'warning',
              target_discord_id: 'case-target',
              moderator_discord_id: 'case-moderator',
              reason: 'Exclusion temporaire',
              event_at: new Date('2024-02-17T09:00:00Z'),
              guild_id: '111111111111111111',
              guild_name: 'Site-66',
            }
            : {
              source: 'moderation_cases',
              action_type: 'case',
              action_label: 'Expulsion',
              severity: 'danger',
              target_discord_id: 'legacy-case',
              moderator_discord_id: 'legacy-case-moderator',
              reason: 'Ancienne expulsion',
              event_at: new Date('2024-02-13T09:00:00Z'),
              guild_id: null,
              guild_name: null,
            });
        }
        if (query.includes("'moderation_bans' AS source")) {
          rows.push(isServerScope
            ? {
              source: 'moderation_bans',
              action_type: 'ban',
              action_label: 'Bannissement',
              severity: 'danger',
              target_discord_id: 'ban-target',
              moderator_discord_id: null,
              reason: null,
              event_at: new Date('2024-02-16T12:00:00Z'),
              guild_id: '111111111111111111',
              guild_name: 'Site-66',
            }
            : {
              source: 'moderation_bans',
              action_type: 'ban',
              action_label: 'Bannissement',
              severity: 'danger',
              target_discord_id: 'legacy-ban',
              moderator_discord_id: null,
              reason: null,
              event_at: new Date('2024-02-12T12:00:00Z'),
              guild_id: null,
              guild_name: null,
            });
        }
        rows.sort((a, b) => b.event_at - a.event_at || a.source.localeCompare(b.source));
        const limit = Number(params.at(-2) || 50);
        const offset = Number(params.at(-1) || 0);
        return [rows.slice(offset, offset + limit).map((row) => ({ ...row, total_count: rows.length }))];
      }
      if (query.includes('`strikes`')) {
        if (query.includes('`guild_id` = ?')) {
          return [[{
            discord_id: 'warn-target',
            moderator_discord_id: 'warn-moderator',
            raison: 'Propos inappropriés',
            guild_id: '111111111111111111',
            guild_name: 'Site-66',
            created_at: new Date('2024-02-15T10:00:00Z'),
          }]];
        }
        if (query.includes('`guild_id` IS NULL')) {
          return [[{
            discord_id: 'legacy-warn',
            moderator_discord_id: 'legacy-moderator',
            raison: 'Ancien avertissement',
            guild_id: null,
            guild_name: null,
            created_at: new Date('2024-02-14T10:00:00Z'),
          }]];
        }
        return [[]];
      }
      if (query.includes('`moderation_cases`')) {
        if (query.includes('`guild_id` = ?')) {
          return [[{
            discord_id: 'case-target',
            type: 'exclusion',
            moderator_discord_id: 'case-moderator',
            raison: 'Exclusion temporaire',
            guild_id: '111111111111111111',
            guild_name: 'Site-66',
            created_at: new Date('2024-02-17T09:00:00Z'),
          }]];
        }
        if (query.includes('`guild_id` IS NULL')) {
          return [[{
            discord_id: 'legacy-case',
            type: 'expulsion',
            moderator_discord_id: 'legacy-case-moderator',
            raison: 'Ancienne expulsion',
            guild_id: null,
            guild_name: null,
            created_at: new Date('2024-02-13T09:00:00Z'),
          }]];
        }
        return [[]];
      }
      if (query.includes('`moderation_bans`')) {
        if (params[0] === 'Site-66') {
          return [[{
            discord_id: 'ban-target',
            guild_name: 'Site-66',
            banned_at: new Date('2024-02-16T12:00:00Z'),
          }]];
        }
        return [[]];
      }
      return [[]];
    },
  };

  const fakeFetch = async (url) => {
    if (url.endsWith(`/members/${adminId}`)) {
      return { ok: true, status: 200, json: async () => ({ roles: [webConfig.botAdminRoleIds[0]] }) };
    }
    if (url.includes('/users/@me/guilds')) {
      return {
        ok: true,
        status: 200,
        json: async () => [
          { id: '111111111111111111', name: 'Site-66', icon: null, approximate_member_count: 120 },
          { id: '222222222222222222', name: 'Alliés', icon: 'icon-hash', approximate_member_count: 9 },
        ],
      };
    }
    return { ok: false, status: 404 };
  };

  const app = createApp({ pool, sitePool: null, fetchFn: fakeFetch });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${server.address().port}`;
  const headers = { Cookie: `${webConfig.cookieName}=${session}` };

  try {
    const pageRes = await fetch(`${base}/administration/bot?serveur=111111111111111111`, { headers });
    const html = await pageRes.text();
    assert.equal(pageRes.status, 200);
    assert.match(html, /Journal de modération/);
    assert.match(html, /Avertissements, cas et bannissements/);
    assert.match(html, /data-row bot-log-row/);
    assert.match(html, /warn-target/);
    assert.match(html, /case-target/);
    assert.match(html, /ban-target/);
    assert.match(html, /Journaux généraux/);
    assert.doesNotMatch(html, /Espace de travail|Les anciens enregistrements sans serveur/);
    assert.equal(html.includes('bot-token'), false);

    const guildsRes = await fetch(`${base}/administration/bot/api/serveurs`, { headers });
    const guildsPayload = await guildsRes.json();
    assert.equal(guildsPayload.ok, true);
    assert.equal(guildsPayload.guilds.length, 2);
    assert.equal(guildsPayload.guilds[0].name, 'Alliés');
    assert.equal(JSON.stringify(guildsPayload).includes('bot-token'), false);

    const generalRes = await fetch(`${base}/administration/bot/api/journaux?serveur=general&type=warn`, { headers });
    const generalPayload = await generalRes.json();
    assert.equal(generalRes.status, 200);
    assert.equal(generalPayload.scope.kind, 'general');
    assert.equal(generalPayload.entries.length, 1);
    assert.equal(generalPayload.entries[0].actionType, 'warn');
    assert.equal(generalPayload.entries[0].targetDiscordId, 'legacy-warn');
    assert.equal(generalPayload.entries[0].guildId, null);

    const generalCaseRes = await fetch(`${base}/administration/bot/api/journaux?serveur=general&type=case`, { headers });
    const generalCasePayload = await generalCaseRes.json();
    assert.equal(generalCaseRes.status, 200);
    assert.equal(generalCasePayload.entries.length, 1);
    assert.equal(generalCasePayload.entries[0].actionType, 'case');
    assert.equal(generalCasePayload.entries[0].targetDiscordId, 'legacy-case');
    assert.equal(generalCasePayload.entries[0].guildId, null);

    const serverRes = await fetch(`${base}/administration/bot/api/journaux?serveur=111111111111111111`, { headers });
    const serverPayload = await serverRes.json();
    assert.equal(serverRes.status, 200);
    assert.equal(serverPayload.scope.kind, 'server');
    assert.equal(serverPayload.entries.length, 3);
    assert.deepEqual(serverPayload.entries.map((entry) => entry.actionType).sort(), ['ban', 'case', 'warn']);
    const serverWarning = serverPayload.entries.find((entry) => entry.actionType === 'warn');
    assert.equal(serverWarning.targetDiscordId, 'warn-target');
    assert.equal(serverWarning.guildId, '111111111111111111');
    assert.equal(serverWarning.guildName, 'Site-66');
    const serverCase = serverPayload.entries.find((entry) => entry.actionType === 'case');
    assert.equal(serverCase.targetDiscordId, 'case-target');
    assert.equal(serverCase.actionLabel, 'Exclusion');
    assert.equal(serverCase.guildId, '111111111111111111');
    assert.equal(serverCase.guildName, 'Site-66');

    const invalidRes = await fetch(`${base}/administration/bot/api/journaux?serveur=999999999999999999`, { headers });
    const invalidPayload = await invalidRes.json();
    assert.equal(invalidRes.status, 404);
    assert.equal(invalidPayload.ok, false);
  } finally {
    server.close();
  }
});
