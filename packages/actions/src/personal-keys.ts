import { z } from 'zod'
import { defineAction } from './define.ts'

// Personal API keys (LIN-339): a key a person makes for themselves, for the `linedesk` CLI, MCP
// clients and scripts. It acts exactly as its maker does today: every workspace they belong to (x-workspace-id picks
// one), with their role there, and instance:admin when they are an instance admin and made the key in a session that
// passed the passkey check. The key is in the result of personalKey.create once and never again.

/** Every personal key starts with this, so a leaked one is easy to find (secret scanners, logs). */
export const PERSONAL_KEY_PREFIX = 'ldp_'

export const personalKeyCreate = defineAction({
  name: 'personalKey.create',
  description:
    'Create a personal API key for yourself: it can do what you can, in every workspace you belong to. The key is returned once.',
  input: z.object({ name: z.string().trim().min(1).max(60) }),
  permission: 'account:own',
  secretResult: true,
})

/** `data` of personalKey.create: `key` is shown once. */
export type PersonalKeyCreated = { personalKeyId: string; key: string; prefix: string }

export const personalKeyList = defineAction({
  name: 'personalKey.list',
  description: 'Your personal API keys: name, the first characters, when each was made and last used. Never the key.',
  input: z.object({}),
  permission: 'account:own',
  readOnly: true,
})

/**
 * How long a key made after a passkey sign-in carries Server admin (LIN-339 security review M3): a key never expires,
 * so the rights the passkey opened must, as a session's do. After that, a new key from a new passkey sign-in.
 */
export const PERSONAL_KEY_ADMIN_DAYS = 30

/** Until when a key carries Server admin: PERSONAL_KEY_ADMIN_DAYS after it was made, if made after a passkey sign-in. */
export function personalKeyAdminUntil(key: { passkey_confirmed: boolean; created_at: string }): string | null {
  const made = Date.parse(key.created_at)
  // A time that cannot be read gives no Server admin, never an error.
  if (!key.passkey_confirmed || !Number.isFinite(made)) return null
  return new Date(made + PERSONAL_KEY_ADMIN_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

/**
 * A key an MCP client got by OAuth sign-in stops working after this many days without use (#268): a reconnect or an
 * uninstalled client leaves its old key behind, and a client_id may be shared by every install, so the server cannot
 * tell which key to drop. Google's refresh tokens expire after six months unused.
 */
export const OAUTH_KEY_IDLE_DAYS = 180
const DAY_MS = 24 * 60 * 60 * 1000

type IdleClock = { oauth_client_id: string | null; created_at: string; last_used_at: string | null }

/** When an OAuth sign-in key stops working unless used before: OAUTH_KEY_IDLE_DAYS after its last use. Null: never. */
export function oauthKeyExpiresAt(key: IdleClock): string | null {
  if (!key.oauth_client_id) return null
  const lastUse = Date.parse(key.last_used_at ?? key.created_at)
  // A time that cannot be read ends the key, never keeps it.
  return new Date(Number.isFinite(lastUse) ? lastUse + OAUTH_KEY_IDLE_DAYS * DAY_MS : 0).toISOString()
}

export function isIdleOAuthKey(key: IdleClock, now: number): boolean {
  const expiresAt = oauthKeyExpiresAt(key)
  return expiresAt !== null && Date.parse(expiresAt) <= now
}

export type PersonalKeySummary = {
  id: string
  name: string
  prefix: string
  /** Made after a passkey sign-in: carries Server admin while its maker is an instance admin, until admin_until. */
  passkey_confirmed: boolean
  /** Until when it carries Server admin (personalKeyAdminUntil); null: never. */
  admin_until: string | null
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
  /** Issued to an MCP client by OAuth sign-in (LIN-126): the key is named after the client. Null: made in the app. */
  oauth_client_id: string | null
  /** When it stops working unless used before (oauthKeyExpiresAt); null: never. */
  expires_at: string | null
}
export type PersonalKeyListData = { keys: PersonalKeySummary[] }

export const personalKeyRevoke = defineAction({
  name: 'personalKey.revoke',
  description: 'Revoke one of your personal API keys: it stops working at once.',
  input: z.object({ personalKeyId: z.string().min(1) }).strict(),
  permission: 'account:own',
})

/**
 * Actions that cannot be undone and are not public (so not marked `destructive`, which is for the public API): over a
 * personal key the CLI asks before each of these too (GET /v1/me/actions says destructive). MCP marks every write.
 */
export const IRREVERSIBLE_ACTIONS: ReadonlySet<string> = new Set([
  'workspace.delete',
  'workspace.deleteOwn',
  'user.disable',
  'instanceAdmin.revoke',
  'team.transferOwnership',
  'team.removeMember',
  'team.leave',
  'membership.remove',
  'phoneNumber.release',
  'assistant.delete',
  'webhook.delete',
  'calendar.disconnect',
  'mail.disconnect',
  'appointmentType.delete',
])
