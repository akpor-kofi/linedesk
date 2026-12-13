// An OAuth sign-in key stops working after OAUTH_KEY_IDLE_DAYS without use (#268): a reconnect or an uninstalled client
// leaves its old key behind, and every install of a metadata-document client shares one client_id. Time is moved by
// backdating created_at and last_used_at, never by waiting.
import { createHash, randomBytes } from 'node:crypto'
import { isIdleOAuthKey, OAUTH_KEY_IDLE_DAYS, oauthKeyExpiresAt } from '@linedesk/actions'
import { personal_keys } from '@linedesk/db'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { db } from '../src/db.ts'
import { INVALID_API_KEYS_PER_IP } from '../src/api-keys.ts'
import { clientMetadata, mcpResource } from '../src/oauth.ts'
import { insertPersonalKey, PERSONAL_KEYS_MAX } from '../src/personal-keys.ts'
import { act, appRequest, createWorkspace, FROM, randomIp, type Workspace } from './helpers.ts'

const DAY_MS = 86_400_000
const IDLE_MS = OAUTH_KEY_IDLE_DAYS * DAY_MS
const CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'

let ws: Workspace
const realFetch = clientMetadata.fetch

beforeAll(async () => {
  ws = await createWorkspace('Brightwater Plumbing & Heating')
  clientMetadata.fetch = async url =>
    url === CLIENT_ID
      ? { client_id: CLIENT_ID, client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }
      : null
})
afterAll(() => {
  clientMetadata.fetch = realFetch
})

/** One sign-in of the metadata-document client, as on one computer: the access token (a personal key) and its id. */
async function connect(who = ws.owner) {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const approved = await act(who, 'oauth.approve', {
    client_id: CLIENT_ID,
    redirect_uri: CALLBACK,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st',
    resource: mcpResource(),
  })
  expect(approved.status).toBe(200)
  const code = new URL(approved.body.data.redirectTo).searchParams.get('code')!
  const res = await appRequest('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', [FROM]: randomIp() },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: CALLBACK,
      client_id: CLIENT_ID,
    }).toString(),
  })
  expect(res.status).toBe(200)
  const key = ((await res.json()) as { access_token: string }).access_token
  return { key, id: await keyIdOf(key) }
}

async function keyIdOf(key: string) {
  const [row] = await db
    .select({ id: personal_keys.id })
    .from(personal_keys)
    .where(eq(personal_keys.key_hash, createHash('sha256').update(key).digest('hex')))
  return row!.id
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

/** Moves a key's clock: when it was connected and last used. */
async function setClock(id: string, clock: { created_at?: string; last_used_at?: string | null }) {
  await db.update(personal_keys).set(clock).where(eq(personal_keys.id, id))
}

async function rowOf(id: string) {
  const [row] = await db.select().from(personal_keys).where(eq(personal_keys.id, id))
  return row!
}

/** Waits for the last-use write a working request starts without awaiting, so it cannot land after a setClock. */
async function lastUseWritten(id: string) {
  await vi.waitFor(async () =>
    expect(Date.parse((await rowOf(id)).last_used_at ?? '0')).toBeGreaterThan(Date.now() - 60_000),
  )
}

async function mcp(key: string, ip = randomIp()) {
  const res = await appRequest('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${key}`,
      [FROM]: ip,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })
  await res.text()
  return res
}

describe('the rule', () => {
  const key = (last_used_at: string | null, oauth_client_id: string | null = CLIENT_ID) => ({
    oauth_client_id,
    created_at: '2026-11-16T09:00:00.000Z',
    last_used_at,
  })

  test('boundary: works until exactly OAUTH_KEY_IDLE_DAYS after the last use, not a millisecond longer', () => {
    const lastUse = Date.parse('2026-12-01T12:00:00.000Z')
    const used = key(new Date(lastUse).toISOString())
    expect(oauthKeyExpiresAt(used)).toBe(new Date(lastUse + IDLE_MS).toISOString())
    expect(isIdleOAuthKey(used, lastUse + IDLE_MS - 1)).toBe(false)
    expect(isIdleOAuthKey(used, lastUse + IDLE_MS)).toBe(true)
  })

  test('a never-used key counts from when it was connected', () => {
    expect(oauthKeyExpiresAt(key(null))).toBe(new Date(Date.parse('2026-11-16T09:00:00.000Z') + IDLE_MS).toISOString())
  })

  test('a key the base code issued (OAuth sign-in shipped 2026-11-16) is not idle at deploy', () => {
    const deploy = Date.parse('2026-12-31T00:00:00.000Z')
    expect(isIdleOAuthKey(key(null), deploy)).toBe(false)
    expect(oauthKeyExpiresAt(key(null))! > '2027-05-14').toBe(true)
  })

  test('a hand-made key never expires', () => {
    expect(oauthKeyExpiresAt(key(null, null))).toBeNull()
    expect(isIdleOAuthKey(key('2000-01-01T00:00:00.000Z', null), Date.now())).toBe(false)
  })

  test('a time that cannot be read ends an OAuth key', () => {
    expect(isIdleOAuthKey({ ...key('not a time'), created_at: 'not a time' }, Date.now())).toBe(true)
  })
})

describe('idle OAuth keys on /mcp', () => {
  test('an OAuth key unused for longer than OAUTH_KEY_IDLE_DAYS is refused on the next /mcp request, like any unknown key', async () => {
    const { key, id } = await connect()
    await setClock(id, { last_used_at: ago(IDLE_MS + 60_000) })
    const res = await mcp(key)
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=')
    expect((await rowOf(id)).revoked_at).not.toBeNull()
  })

  test('a key used within OAUTH_KEY_IDLE_DAYS keeps working, and a use resets the clock', async () => {
    const { key, id } = await connect()
    await setClock(id, { created_at: ago(IDLE_MS * 2), last_used_at: ago(IDLE_MS - 60 * 60_000) })
    expect((await mcp(key)).status).toBe(200)
    await vi.waitFor(async () =>
      expect(Date.parse((await rowOf(id)).last_used_at!)).toBeGreaterThan(Date.now() - 60_000),
    )
    expect((await mcp(key)).status).toBe(200)
  })

  test('a never-used key expires OAUTH_KEY_IDLE_DAYS after it was connected', async () => {
    const stillFresh = await connect()
    await setClock(stillFresh.id, { created_at: ago(IDLE_MS - 60_000), last_used_at: null })
    expect((await mcp(stillFresh.key)).status).toBe(200)

    const neverUsed = await connect()
    await setClock(neverUsed.id, { created_at: ago(IDLE_MS + 60_000), last_used_at: null })
    expect((await mcp(neverUsed.key)).status).toBe(401)
  })

  test('second machine: two keys of one client_id both work while both are used; one going idle leaves the other working', async () => {
    const first = await connect()
    const second = await connect()
    expect((await mcp(first.key)).status).toBe(200)
    expect((await mcp(second.key)).status).toBe(200)
    await lastUseWritten(first.id)

    await setClock(first.id, { last_used_at: ago(IDLE_MS + 60_000) })
    expect((await mcp(first.key)).status).toBe(401)
    expect((await mcp(second.key)).status).toBe(200)
    expect((await rowOf(second.id)).revoked_at).toBeNull()
  })

  test('reconnect: the key left behind by a reconnect stops working after OAUTH_KEY_IDLE_DAYS idle; the new one works', async () => {
    const before = await connect()
    const after = await connect()
    // The client now sends only the new key, so the old one is never used again.
    expect((await mcp(after.key)).status).toBe(200)
    expect((await mcp(before.key)).status).toBe(200)
    await lastUseWritten(before.id)
    await setClock(before.id, { last_used_at: ago(IDLE_MS + 60_000) })
    expect((await mcp(before.key)).status).toBe(401)
    expect((await mcp(after.key)).status).toBe(200)
  })

  test('a hand-made personal key idle for longer than OAUTH_KEY_IDLE_DAYS still works', async () => {
    const { row, key } = await insertPersonalKey(db, ws.owner.userId, 'Laptop command line', {})
    await setClock(row.id, { created_at: ago(IDLE_MS * 3), last_used_at: ago(IDLE_MS * 2) })
    expect((await mcp(key)).status).toBe(200)
  })

  test('a key issued by the base code keeps working after deploy with no reconnect', async () => {
    // The base code wrote the same row (no new column): connected and used, or never used, within the window.
    const used = await connect()
    await setClock(used.id, { created_at: ago(27 * DAY_MS), last_used_at: ago(DAY_MS) })
    const unused = await connect()
    await setClock(unused.id, { created_at: ago(27 * DAY_MS), last_used_at: null })
    expect((await mcp(used.key)).status).toBe(200)
    expect((await mcp(unused.key)).status).toBe(200)
  })

  test('an expired key cannot be revived: a late last-use write does not bring it back', async () => {
    const { key, id } = await connect()
    await setClock(id, { last_used_at: ago(IDLE_MS + 60_000) })
    expect((await mcp(key)).status).toBe(401)
    await setClock(id, { last_used_at: new Date().toISOString() })
    expect((await mcp(key)).status).toBe(401)
  })
})

describe('a client retrying its expired key', () => {
  const retries = INVALID_API_KEYS_PER_IP + 1

  /** The expired key sent `retries` times from one address: each a 401 that sends the client to sign in again. */
  async function retryExpired(key: string, ip: string) {
    for (let i = 0; i < retries; i++) {
      const res = await mcp(key, ip)
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toContain('resource_metadata=')
    }
  }

  test('a key expired on request, retried past the invalid-key limit, does not lock out the key signed in for next', async () => {
    const ip = randomIp()
    const old = await connect()
    await setClock(old.id, { last_used_at: ago(IDLE_MS + 60_000) })
    await retryExpired(old.key, ip)
    const fresh = await connect()
    expect((await mcp(fresh.key, ip)).status).toBe(200)
  })

  test('a key expired by the sweep at the next sign-in, retried past the invalid-key limit, does not lock out the new key', async () => {
    const ip = randomIp()
    const old = await connect()
    await setClock(old.id, { last_used_at: ago(IDLE_MS + 60_000) })
    const fresh = await connect()
    expect((await rowOf(old.id)).revoked_at).not.toBeNull()
    await retryExpired(old.key, ip)
    expect((await mcp(fresh.key, ip)).status).toBe(200)
  })

  test('a key revoked by hand while in use still counts as refused: retried past the limit, the address gets 429', async () => {
    const ip = randomIp()
    const { key, id } = await connect()
    expect((await mcp(key)).status).toBe(200)
    expect((await act(ws.owner, 'personalKey.revoke', { personalKeyId: id })).status).toBe(200)
    const statuses = []
    for (let i = 0; i < retries; i++) statuses.push((await mcp(key, ip)).status)
    expect(statuses.at(-1)).toBe(429)
    const fresh = await connect()
    expect((await mcp(fresh.key, ip)).status).toBe(429)
  })

  test('a last-use write that lands after the key was revoked leaves the row as it was revoked', async () => {
    const { key, id } = await connect()
    await setClock(id, { last_used_at: ago(DAY_MS) })
    const idleSince = ago(IDLE_MS + 60_000)
    const waitingForLock = async () =>
      (await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_locks where not granted`)).rows[0]!.n
    let release!: () => void
    const held = new Promise<void>(r => (release = r))
    // Holds the row while the request's last-use write queues behind it, then revokes the key as expiry would.
    const revoking = db.transaction(async tx => {
      await tx.select().from(personal_keys).where(eq(personal_keys.id, id)).for('update')
      await held
      await tx
        .update(personal_keys)
        .set({ last_used_at: idleSince, revoked_at: new Date().toISOString() })
        .where(eq(personal_keys.id, id))
    })
    expect((await mcp(key)).status).toBe(200)
    await vi.waitFor(async () => expect(await waitingForLock()).toBeGreaterThan(0))
    release()
    await revoking
    await vi.waitFor(async () => expect(await waitingForLock()).toBe(0))
    expect(Date.parse((await rowOf(id)).last_used_at!)).toBe(Date.parse(idleSince))
  })
})

describe('the key limit', () => {
  test('an idle key does not count toward the key limit, and signing in again after expiry works', async () => {
    const own = await createWorkspace('Idle keys')
    const handMade = PERSONAL_KEYS_MAX - 1
    for (let i = 0; i < handMade; i++) await insertPersonalKey(db, own.owner.userId, `Script ${i}`, {})
    const old = await connect(own.owner)
    // Full: one more sign-in is refused while every key still works.
    const refused = await act(own.owner, 'oauth.approve', {
      client_id: CLIENT_ID,
      redirect_uri: CALLBACK,
      response_type: 'code',
      code_challenge: createHash('sha256').update('v').digest('base64url'),
      code_challenge_method: 'S256',
      state: 'st',
      resource: mcpResource(),
    })
    expect(refused.status).not.toBe(200)

    await setClock(old.id, { last_used_at: ago(IDLE_MS + 60_000) })
    const again = await connect(own.owner)
    expect((await mcp(again.key)).status).toBe(200)
    expect((await rowOf(old.id)).revoked_at).not.toBeNull()
    const open = await db
      .select({ id: personal_keys.id })
      .from(personal_keys)
      .where(and(eq(personal_keys.user_id, own.owner.userId), isNull(personal_keys.revoked_at)))
    expect(open).toHaveLength(PERSONAL_KEYS_MAX)
  })

  test('the key list gives when an OAuth key stops working, and nothing for a hand-made one', async () => {
    const own = await createWorkspace('Key list')
    const { id } = await connect(own.owner)
    const lastUse = ago(DAY_MS)
    await setClock(id, { last_used_at: lastUse })
    await insertPersonalKey(db, own.owner.userId, 'Laptop command line', {})
    const res = await act(own.owner, 'personalKey.list', {})
    const keys = res.body.data.keys as { id: string; expires_at: string | null }[]
    expect(keys.find(k => k.id === id)!.expires_at).toBe(new Date(Date.parse(lastUse) + IDLE_MS).toISOString())
    expect(keys.find(k => k.id !== id)!.expires_at).toBeNull()
  })
})
