// Personal API keys (LIN-339): a key a person makes for themselves, for the `linedesk` CLI, MCP
// clients and scripts. It acts exactly as its maker does today (context.ts personActor): every workspace they belong
// to (x-workspace-id picks one, else their first), their role there, read only in a disabled one, and instance:admin
// when they are an instance admin and made the key in a session that passed the passkey check (as a session gets it).
// No session: what needs a fresh sign-in, a passkey or a browser is refused (PERSONAL_KEY_REFUSED, run-action.ts).
// Stored as a SHA-256 hash (the key has 256 random bits); the same per-address and per-key limits as workspace keys.
import { createHash, randomBytes } from 'node:crypto'
import {
  isIdleOAuthKey,
  OAUTH_KEY_IDLE_DAYS,
  oauthKeyExpiresAt,
  PERSONAL_KEY_PREFIX,
  personalKeyAdminUntil,
  type PersonalKeyCreated,
  type PersonalKeyListData,
  type PersonalKeySummary,
  type Permission,
} from '@linedesk/actions'
import { personal_keys, type Tx, user } from '@linedesk/db'
import { and, desc, eq, isNotNull, isNull, lte, type SQL, sql } from 'drizzle-orm'
import { adminSecondFactorRequired } from './admin-second-factor.ts'
import { mustConfirmEmail } from './auth-methods.ts'
import { noteRefusedKey, noteWorkingKey, tooManyInvalidApiKeys, workedRecently } from './api-keys.ts'
import { type Actor, personActor } from './context.ts'
import { db } from './db.ts'
import { sendNotice } from './email.ts'
import { localeForEmail } from './email-locale.ts'
import { personalKeyCreatedEmail } from './emails/templates.ts'
import { type Handler, Forbidden, Reject } from './handler-context.ts'
import { isInstanceAdmin } from './instance-admin.ts'
import { personalKeyStepUpNeeded, personalKeyStepUpRefusal } from './owner-step-up.ts'

/** Shown in lists to tell keys apart: the prefix and 8 characters of the key. */
const SHOWN_LENGTH = PERSONAL_KEY_PREFIX.length + 8
/** last_used_at is written at most this often per key. */
const LAST_USED_EVERY_MS = 60_000
/** Keys one person may have that are not revoked. */
export const PERSONAL_KEYS_MAX = 25

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')
const newKey = () => `${PERSONAL_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
const newId = () => `pkey_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`

export const isPersonalKey = (bearer: string) => bearer.startsWith(PERSONAL_KEY_PREFIX)
const WELL_FORMED_KEY = new RegExp(`^${PERSONAL_KEY_PREFIX}[A-Za-z0-9_-]{43}$`)

/** isIdleOAuthKey in SQL: OAuth sign-in keys not revoked yet and unused for OAUTH_KEY_IDLE_DAYS at `now`. */
function idleOAuthKeys(now: Date) {
  const lastUseBefore = new Date(now.getTime() - OAUTH_KEY_IDLE_DAYS * 86_400_000).toISOString()
  return and(
    isNotNull(personal_keys.oauth_client_id),
    isNull(personal_keys.revoked_at),
    lte(sql`coalesce(${personal_keys.last_used_at}, ${personal_keys.created_at})`, lastUseBefore),
  )
}

/** Marks idle OAuth sign-in keys revoked, so they leave the count and can never work again. */
async function revokeIdleKeys(tx: Tx, which: SQL, now: Date) {
  await tx
    .update(personal_keys)
    .set({ revoked_at: now.toISOString() })
    .where(and(which, idleOAuthKeys(now)))
}

/**
 * Whether an OAuth sign-in key had been unused for OAUTH_KEY_IDLE_DAYS when it was revoked. Infers the state at
 * revocation, not the cause: true for the idle expiry (on request and the sweep) and for a revoke by hand after that.
 */
const wasIdleWhenRevoked = (row: typeof personal_keys.$inferSelect) =>
  row.revoked_at !== null && isIdleOAuthKey(row, Date.parse(row.revoked_at))

/**
 * The actor for a Bearer personal key, or null when the key is unknown, revoked or an idle OAuth sign-in key (revoked
 * now), or its maker's account is gone or disabled. Worked out on every request from the maker's account as it is
 * now: a role change, a removal from a workspace or a lost instance-admin flag apply to the key at once. `requested` is
 * the workspace the request names.
 */
export async function actorForPersonalKey(
  key: string,
  ip: string | null,
  requested: string | null,
): Promise<Actor | null> {
  const hash = hashKey(key)
  // From an address with too many refused keys, only a key that worked lately is looked up (api-keys.ts).
  if (tooManyInvalidApiKeys(ip) && !(WELL_FORMED_KEY.test(key) && workedRecently(hash))) return null
  const [found] = await db
    .select({ row: personal_keys, account: user })
    .from(personal_keys)
    .innerJoin(user, eq(user.id, personal_keys.user_id))
    .where(eq(personal_keys.key_hash, hash))
  if (!found || found.account.disabledAt) {
    noteRefusedKey(ip)
    return null
  }
  // A genuine OAuth key that had gone idle is not counted against the address, neither when it expires nor on any
  // retry after: the client retrying it must not lock out the key it signs in for next. Any other refusal counts.
  if (found.row.revoked_at) {
    if (!wasIdleWhenRevoked(found.row)) noteRefusedKey(ip)
    return null
  }
  const now = new Date()
  if (isIdleOAuthKey(found.row, now.getTime())) {
    await revokeIdleKeys(db, eq(personal_keys.id, found.row.id), now)
    return null
  }
  const { row, account } = found
  // Server admin as a session has it: where the install asks for the passkey check, only with it, which a key carries
  // from the passkey sign-in it was made after, for PERSONAL_KEY_ADMIN_DAYS (security review M3). Without it the key
  // is refused as such a session is ('confirm').
  // A key issued to an MCP client by OAuth sign-in (oauth.ts) never has Server admin, whatever the install's checks.
  const admin = isInstanceAdmin(account) && !row.oauth_client_id
  const adminUntil = personalKeyAdminUntil(row)
  const adminConfirmed = admin && adminUntil !== null && Date.parse(adminUntil) > Date.now()
  const adminOpen = admin && (adminConfirmed || !adminSecondFactorRequired())
  const extraPermissions: Permission[] = admin
    ? adminOpen
      ? ['instance:admin', 'setupLink:end']
      : ['setupLink:end']
    : []
  const actor = await personActor(account.id, requested, extraPermissions, [], {
    personalKeyId: row.id,
    ...(row.oauth_client_id ? { oauthKey: true as const } : {}),
    ...(adminConfirmed ? { passkeyConfirmed: true as const } : {}),
    ...(admin && !adminOpen ? { adminSecondFactor: 'confirm' as const } : {}),
    ...(mustConfirmEmail(account.emailVerified) ? { emailUnverified: true as const } : {}),
  })
  if (!actor) {
    noteRefusedKey(ip)
    return null
  }
  noteWorkingKey(hash)
  if (!row.last_used_at || now.getTime() - Date.parse(row.last_used_at) > LAST_USED_EVERY_MS) {
    void db
      .update(personal_keys)
      .set({ last_used_at: now.toISOString() })
      // Not once revoked: a late write would hide that the key had been idle when it was revoked.
      .where(and(eq(personal_keys.id, row.id), isNull(personal_keys.revoked_at)))
      .catch(e =>
        console.error(`could not note the use of personal key ${row.id}: ${e instanceof Error ? e.message : e}`),
      )
  }
  return actor
}

/**
 * One key-making at a time per person, so two at once cannot both pass the count; throws when they have
 * PERSONAL_KEYS_MAX keys already. Inside the transaction that makes the key.
 */
export async function lockAndCountKeys(tx: Tx, userId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`personal_keys:${userId}`}))`)
  await revokeIdleKeys(tx, eq(personal_keys.user_id, userId), new Date())
  const open = await tx
    .select({ id: personal_keys.id })
    .from(personal_keys)
    .where(and(eq(personal_keys.user_id, userId), isNull(personal_keys.revoked_at)))
  if (open.length >= PERSONAL_KEYS_MAX)
    throw new Reject(`at most ${PERSONAL_KEYS_MAX} personal keys: revoke one first`, 'TOO_MANY_KEYS')
}

/** A new key for `userId`: stored as its hash, returned once. `oauthClientId`: issued by OAuth sign-in (oauth.ts). */
export async function insertPersonalKey(
  tx: Tx,
  userId: string,
  name: string,
  opts: { passkeyConfirmed?: boolean; oauthClientId?: string },
) {
  const key = newKey()
  const [row] = await tx
    .insert(personal_keys)
    .values({
      id: newId(),
      user_id: userId,
      name,
      prefix: key.slice(0, SHOWN_LENGTH),
      key_hash: hashKey(key),
      passkey_confirmed: opts.passkeyConfirmed === true,
      oauth_client_id: opts.oauthClientId ?? null,
    })
    .returning()
  return { row: row!, key }
}

/**
 * The person hears of every new key, as of a new passkey (security review M2): one made from a stolen session is
 * noticed. Run after the commit and not awaited by the request: a slow or broken mail server must not fail it.
 */
export async function noticeNewKey(userId: string, name: string, prefix: string) {
  const [account] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId))
  if (!account?.email) return
  const locale = await localeForEmail(db, account.email)
  sendNotice({ to: account.email, ...personalKeyCreatedEmail(name, prefix, undefined, locale) }, 'personal key email')
}

/**
 * Only the person, signed in as themselves, manages their keys: never a key (it has no account:own either), never an
 * instance admin signed in as them, never a setup link.
 */
export function refuseNonPerson(actor: Actor): string {
  if (
    actor.personalKeyId ||
    actor.apiKeyId ||
    actor.setupKeyId ||
    actor.callId ||
    actor.role === 'agent' ||
    !actor.sessionId
  )
    throw new Forbidden('personal API keys are managed in the app, signed in as yourself')
  if (actor.impersonation) throw new Forbidden('not while signed in as someone else')
  return actor.actorId
}

/** Someone's personal keys as Account settings lists them, newest first: never the key itself. */
export async function personalKeysOf(tx: Tx, userId: string): Promise<PersonalKeySummary[]> {
  const rows = await tx
    .select({
      id: personal_keys.id,
      name: personal_keys.name,
      prefix: personal_keys.prefix,
      passkey_confirmed: personal_keys.passkey_confirmed,
      oauth_client_id: personal_keys.oauth_client_id,
      created_at: personal_keys.created_at,
      last_used_at: personal_keys.last_used_at,
      revoked_at: personal_keys.revoked_at,
    })
    .from(personal_keys)
    .where(eq(personal_keys.user_id, userId))
    .orderBy(desc(personal_keys.created_at))
  return rows.map(r => ({ ...r, admin_until: personalKeyAdminUntil(r), expires_at: oauthKeyExpiresAt(r) }))
}

export const personalKeyHandlers: Record<string, Handler> = {
  'personalKey.create': async ({ tx, actor, onCommit }, input: { name: string }) => {
    const userId = refuseNonPerson(actor)
    // A recent passkey or authenticator confirmation, or sign-in (security review M2): run-action answers it first.
    const stepUp = await personalKeyStepUpNeeded(tx, actor)
    if (stepUp) throw new Forbidden(personalKeyStepUpRefusal(stepUp).error)
    await lockAndCountKeys(tx, userId)
    const { row, key } = await insertPersonalKey(tx, userId, input.name, {
      // Only an instance admin's key carries the check, and only a passkey sign-in: a code from the authenticator app
      // can be phished, and the key outlives the session (security review M3). A passkey sign-in before becoming
      // an instance admin gives a key nothing.
      passkeyConfirmed: actor.passkeySignedIn === true && actor.permissions.includes('instance:admin'),
    })
    const data: PersonalKeyCreated = { personalKeyId: row.id, key, prefix: row.prefix }
    onCommit?.(() => noticeNewKey(userId, input.name, row.prefix))
    return { rows: {}, data }
  },

  'personalKey.list': async ({ tx, actor }) => {
    const data: PersonalKeyListData = { keys: await personalKeysOf(tx, refuseNonPerson(actor)) }
    return { rows: {}, data }
  },

  'personalKey.revoke': async ({ tx, actor, now }, input: { personalKeyId: string }) => {
    const userId = refuseNonPerson(actor)
    const [row] = await tx
      .update(personal_keys)
      .set({ revoked_at: now })
      .where(
        and(
          eq(personal_keys.id, input.personalKeyId),
          eq(personal_keys.user_id, userId),
          isNull(personal_keys.revoked_at),
        ),
      )
      .returning({ id: personal_keys.id })
    if (!row) throw new Reject('personal key not found')
    return { rows: {}, data: { personalKeyId: row.id } }
  },
}
