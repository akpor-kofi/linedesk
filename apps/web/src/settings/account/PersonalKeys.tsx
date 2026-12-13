// Account settings, Personal API keys (LIN-339): keys a person makes for themselves, for the `linedesk` CLI, MCP
// clients and scripts. A key acts as its maker does (every workspace, their role there), so it lives on the Account
// page, not in a workspace's Developers settings. Made, listed and revoked only signed in as yourself (the server
// refuses keys and support access); the key is shown once with Copy, revoking asks first.
import {
  OAUTH_KEY_IDLE_DAYS,
  type PersonalKeyCreated,
  type PersonalKeyListData,
  type PersonalKeySummary,
} from '@linedesk/actions'
import { msg } from '@linedesk/i18n'
import { useT } from '@linedesk/i18n/react'
import { type FormEvent, useState } from 'react'
import { setQueryData, useQuery } from '../../cachedQuery.ts'
import { fmt } from '../../i18n/format.ts'
import { useDialogFlag } from '../../shell/dialogAddress.ts'
import { Input, FormField } from '../../ui/form.tsx'
import { SubPage } from '../../ui/SubPage.tsx'
import { Badge, Button } from '../../ui/kit.tsx'
import { List, ListEmpty, ListRow } from '../../ui/list.tsx'
import { Loading, SkeletonList } from '../../ui/LoadStates.tsx'
import { Section } from '../fields.tsx'
import { useImpersonating } from '../../supportAccess.ts'
import { callAction, readAction } from '../settings-api.ts'
import { loadSupportKeys, SUPPORT } from './account-api.ts'
import { StepUpFields, StepUpSubmit, useKeyStepUp } from './KeyStepUp.tsx'

const KEYS = 'personalKey.list'
const loadKeys = () => readAction<PersonalKeyListData>(KEYS)
const day = (iso: string) => fmt().dateTime(new Date(iso), { month: 'short', day: 'numeric', year: 'numeric' })

export function PersonalKeys() {
  const t = useT()
  const support = useImpersonating()
  // During support access: the person's keys as they see them, never kept (account/index.tsx, AccountSettings).
  const keys = useQuery(support ? SUPPORT.keys : KEYS, support ? loadSupportKeys : loadKeys, { persist: !support })
  // Create key is a sub page with its own address (`#account/apiKeys?newKey`, LIN-957): a link opens it, Back and Esc
  // close it. The key it made shows on the same page, once.
  const [creating, showCreating, hideCreating] = useDialogFlag('newKey')
  const [status, setStatus] = useState<string | null>(null)
  const active = keys.data?.keys.filter(isWorking) ?? []
  return (
    <Section
      id="ac-api-keys"
      learnMore="developers/api"
      title={t('account.nav.apiKeys.label')}
      help={t('account.apiKeys.help', { cli: 'linedesk login --url', origin: window.location.origin, mcp: '/mcp' })}
      actions={
        <Button size="sm" icon="plus" onClick={showCreating}>
          {t('account.apiKeys.create')}
        </Button>
      }
    >
      <Loading
        what={t('account.nav.apiKeys.label')}
        loading={keys.data === undefined}
        error={keys.error}
        onRetry={() => void keys.reload()}
        skeleton={<SkeletonList rows={1} aside action />}
      >
        {active.length === 0 ? (
          <ListEmpty>{t('account.apiKeys.empty')}</ListEmpty>
        ) : (
          <List label={t('account.nav.apiKeys.label')}>
            {active.map(k => (
              <KeyRow key={k.id} personalKey={k} onDone={setStatus} />
            ))}
          </List>
        )}
      </Loading>
      {status && (
        <p className="help" role="status">
          {status}
        </p>
      )}
      {creating && <CreateKey onClose={hideCreating} />}
    </Section>
  )
}

/** Not revoked, and not an OAuth sign-in key gone idle (the server marks it revoked when it next sees it). */
const isWorking = (k: PersonalKeySummary) => !k.revoked_at && !(k.expires_at && Date.parse(k.expires_at) <= Date.now())

function KeyRow({ personalKey, onDone }: { personalKey: PersonalKeySummary; onDone: (text: string) => void }) {
  const t = useT()
  const [busy, setBusy] = useState(false)
  /** Revoke asks once in place (click again), like a workspace API key: no browser dialog. */
  const [confirming, setConfirming] = useState(false)
  async function revoke() {
    if (!confirming) return setConfirming(true)
    setBusy(true)
    try {
      await callAction('personalKey.revoke', { personalKeyId: personalKey.id })
      setQueryData<PersonalKeyListData | undefined>(
        KEYS,
        d => d && { keys: d.keys.filter(k => k.id !== personalKey.id) },
        { persist: true },
      )
      onDone(t('account.apiKeys.revoked', { name: personalKey.name }))
    } catch (e) {
      onDone((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <ListRow
      className="k-key-row"
      title={
        // A client's own name (OAuth sign-in): shown as its words, in quotes.
        personalKey.oauth_client_id ? t('account.apiKeys.oauthKeyName', { name: personalKey.name }) : personalKey.name
      }
      sub={
        <>
          {/* A key an MCP client got by OAuth sign-in (LIN-126): named after the client, revoked here like the others. */}
          {personalKey.oauth_client_id && (
            <span title={t('account.apiKeys.connectedTip', { name: personalKey.name })}>
              {t('account.apiKeys.connectedWith', { name: personalKey.name })} ·{' '}
            </span>
          )}
          <code className="k-key-prefix">{personalKey.prefix}…</code> ·{' '}
          {personalKey.last_used_at
            ? t('settings.developers.usedOn', {
                created: day(personalKey.created_at),
                used: day(personalKey.last_used_at),
              })
            : t('settings.developers.neverUsed', { created: day(personalKey.created_at) })}
        </>
      }
      below={
        personalKey.expires_at && (
          <p className="k-key-expiry">
            {t('account.apiKeys.idleExpiry', { days: OAUTH_KEY_IDLE_DAYS, date: day(personalKey.expires_at) })}
          </p>
        )
      }
      aside={
        personalKey.admin_until &&
        Date.parse(personalKey.admin_until) > Date.now() && (
          <Badge tone="outline" title={t('account.apiKeys.serverAdminTip', { until: day(personalKey.admin_until) })}>
            {t('account.apiKeys.serverAdmin')}
          </Badge>
        )
      }
      actions={
        <Button
          size="sm"
          variant={confirming ? 'danger' : 'ghost'}
          disabled={busy}
          onClick={revoke}
          onBlur={() => setConfirming(false)}
          title={
            confirming
              ? t('account.apiKeys.revokeConfirmTip')
              : t('settings.developers.revokeTip', { name: personalKey.name })
          }
        >
          {confirming ? t('settings.developers.revokeKey') : t('settings.developers.revoke')}
        </Button>
      }
    />
  )
}

function CreateKey({ onClose }: { onClose: () => void }) {
  const t = useT()
  const [name, setName] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  // Making a key needs a recent sign-in or confirmation (KeyStepUp.tsx), asked for here when the server says so.
  const stepUp = useKeyStepUp(
    async () => {
      const result = await callAction<PersonalKeyCreated>('personalKey.create', { name: name.trim() })
      setCreated(result.key)
      // The row as the server has it (passkey_confirmed is for the server to say), shown before the dialog closes.
      void loadKeys()
        .then(d => setQueryData<PersonalKeyListData | undefined>(KEYS, d, { persist: true }))
        .catch(() => {})
    },
    err => (err as Error).message,
  )

  function submit(e: FormEvent) {
    e.preventDefault()
    stepUp.submit()
  }

  if (created)
    return (
      <SubPage
        key="created" // a new page, so focus moves to its heading (Esc, Tab)
        back={t('account.nav.apiKeys.label')}
        title={t('account.apiKeys.created.title')}
        description={t('settings.developers.created.description')}
        onClose={onClose}
        footer={
          <Button variant="primary" onClick={onClose}>
            {t('settings.developers.created.done')}
          </Button>
        }
      >
        <div className="k-secret-row">
          <Input
            readOnly
            value={created}
            aria-label={t('settings.developers.created.key')}
            onFocus={e => e.currentTarget.select()}
          />
          <Button
            onClick={() =>
              navigator.clipboard.writeText(created).then(
                () => setCopied(t('settings.developers.created.copied')),
                () => setCopied(t('settings.developers.created.copyFailed')),
              )
            }
          >
            {t('common.copy.copy')}
          </Button>
        </div>
        {copied && (
          <p className="help" role="status">
            {copied}
          </p>
        )}
      </SubPage>
    )

  return (
    <SubPage
      back={t('account.nav.apiKeys.label')}
      title={t('account.apiKeys.dialog.title')}
      description={t('account.apiKeys.dialog.description')}
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.action.cancel')}
          </Button>
          <StepUpSubmit
            stepUp={stepUp}
            label={t('settings.developers.dialog.create')}
            busyLabel={t('settings.developers.dialog.creating')}
            disabled={!name.trim()}
          />
        </>
      }
    >
      <FormField
        id="ac-key-name"
        label={t('settings.developers.dialog.name')}
        error={stepUp.signInFirst ? t('account.apiKeys.signInFirst') : stepUp.error}
      >
        <Input
          id="ac-key-name"
          maxLength={60}
          placeholder={t('account.apiKeys.dialog.namePlaceholder')}
          value={name}
          invalid={Boolean(stepUp.error)}
          onChange={e => setName(e.target.value)}
        />
      </FormField>
      <StepUpFields
        stepUp={stepUp}
        id="ac-key-code"
        texts={{
          withEither: msg('account.apiKeys.confirm.withEither'),
          withPasskey: msg('account.apiKeys.confirm.withPasskey'),
        }}
      />
    </SubPage>
  )
}
