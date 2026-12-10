import { devProvider } from './dev.ts'
import { installCarrierName, sipTlsFromEnv, type TelephonyProvider } from './provider.ts'
import { createTelnyxProvider } from './telnyx.ts'
import { createTelnyxOutbound, type OutboundSip, TRANSFER_OUTBOUND_NAME, telnyxSpendLimits } from './telnyx-outbound.ts'
import { createTwilioProvider } from './twilio.ts'
import { createTwilioOutbound, TWILIO_OUTBOUND_NAME, twilioBlockedCountries } from './twilio-outbound.ts'

export * from './provider.ts'
export {
  DEV_LOOKUP,
  devForwardingOutcome,
  devNoFreeAreaCodes,
  devProvider,
  devRequirementGroup,
  type DevForwardingOutcome,
} from './dev.ts'
export { decideDevReview, devRegulatory, devUploadCount } from './dev-regulatory.ts'
export { createTelnyxRegulatory, telnyxGroupStatus, telnyxOrderStatus, telnyxRequirement } from './telnyx-regulatory.ts'
export { createTelnyxProvider, telnyxLineType, telnyxRequirementGroupUrl, type TelnyxOptions } from './telnyx.ts'
export {
  createTelnyxOutbound,
  DEFAULT_SPEND_LIMITS,
  SPEND_LIMIT_WARN_ABOVE,
  setTelnyxDestinations,
  sipUserName,
  spendLimitWarnings,
  telnyxSpendLimits,
  TRANSFER_OUTBOUND_NAME,
  type OutboundSip,
  type TelnyxOutboundOptions,
  type TelnyxSpendLimits,
} from './telnyx-outbound.ts'
export { createTwilioProvider, twilioLineType, type TwilioOptions } from './twilio.ts'
export {
  createTwilioOutbound,
  TWILIO_OUTBOUND_NAME,
  twilioBlockedCountries,
  type TwilioOutboundOptions,
} from './twilio-outbound.ts'
export {
  createDevTextProvider,
  createTelnyxTextProvider,
  TEXT_SEND_TIMEOUT_MS,
  TextMessageError,
  type TelnyxTextOptions,
  type TextMessageErrorCode,
  type TextMessageProvider,
} from './text-messages.ts'
export {
  ALLOWED_ADDRESSES_ENV,
  DEFAULT_ALLOWED_ADDRESSES,
  type InboundAllowlist,
  inboundAllowlistFromEnv,
  isAddressOrRange,
  parseInboundAllowlist,
} from './inbound-allowlist.ts'
export {
  addressListsApply,
  INBOUND_ROOM_PREFIX,
  INBOUND_TRUNK_NAME,
  inboundTrunkSettings,
  isLivekitCloud,
  SRTP_SETTING,
  type SrtpPolicy,
  srtpPolicyFromEnv,
} from './livekit-inbound.ts'
export {
  CARRIER_SIGNALING_ADDRESSES,
  type CarrierSignalingAddresses,
  type SignalingCarrier,
} from './signaling-addresses.ts'

type Env = Record<string, string | undefined>

/**
 * The provider selected by TELEPHONY_PROVIDER. Without it the provider is `dev`, which never
 * reaches a carrier: buying numbers always takes an explicit choice. Throws naming a missing variable.
 */
export function telephonyProviderFromEnv(env: Env): TelephonyProvider {
  const name = env.TELEPHONY_PROVIDER || 'dev'
  if (name === 'dev') return devProvider
  if (name === 'twilio') {
    const missing = (['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'] as const).filter(key => !env[key])
    if (missing.length) throw new Error(`${missing.join(', ')} not set (needed for TELEPHONY_PROVIDER=twilio)`)
    return createTwilioProvider({ accountSid: env.TWILIO_ACCOUNT_SID!, authToken: env.TWILIO_AUTH_TOKEN! })
  }
  if (name === 'telnyx') {
    if (!env.TELNYX_API_KEY) throw new Error('TELNYX_API_KEY is not set')
    return createTelnyxProvider({ apiKey: env.TELNYX_API_KEY, publicKey: env.TELNYX_PUBLIC_KEY })
  }
  throw new Error(`unknown TELEPHONY_PROVIDER "${name}" (use telnyx, twilio or dev)`)
}

/** Destinations Twilio would block for this install (empty for other carriers). */
export async function transferBlockedCountriesFromEnv(
  env: Env,
  countries: readonly string[] = [],
  doFetch?: typeof fetch,
): Promise<string[]> {
  if ((env.TELEPHONY_PROVIDER || 'dev') !== 'twilio') return []
  const missing = (['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'] as const).filter(key => !env[key])
  if (missing.length)
    throw new Error(missing.join(', ') + ' not set (needed for TELEPHONY_PROVIDER=twilio)')
  return twilioBlockedCountries(
    { accountSid: env.TWILIO_ACCOUNT_SID!, authToken: env.TWILIO_AUTH_TOKEN!, fetch: doFetch },
    countries,
  )
}

/**
 * The SIP credentials warm transfer dials out with, on the install's own carrier
 * (Telnyx or Twilio).
 */
export async function transferOutboundSipFromEnv(
  env: Env,
  doFetch?: typeof fetch,
  destinations?: readonly string[],
): Promise<OutboundSip> {
  const name = env.TELEPHONY_PROVIDER || 'dev'
  if (name === 'twilio') {
    const missing = (['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'] as const).filter(key => !env[key])
    if (missing.length)
      throw new Error(missing.join(', ') + ' not set (needed for TELEPHONY_PROVIDER=twilio)')
    return createTwilioOutbound({
      accountSid: env.TWILIO_ACCOUNT_SID!,
      authToken: env.TWILIO_AUTH_TOKEN!,
      name: installCarrierName(TWILIO_OUTBOUND_NAME),
      secure: sipTlsFromEnv(env),
      fetch: doFetch,
    }).ensureOutboundSip()
  }
  if (name !== 'telnyx')
    throw new Error('warm transfer dials out through Telnyx or Twilio (TELEPHONY_PROVIDER is ' + name + ')')
  if (!env.TELNYX_API_KEY) throw new Error('TELNYX_API_KEY is not set')
  return createTelnyxOutbound({
    apiKey: env.TELNYX_API_KEY,
    name: installCarrierName(TRANSFER_OUTBOUND_NAME),
    destinations,
    spendLimits: telnyxSpendLimits(env),
    secure: sipTlsFromEnv(env),
    fetch: doFetch,
  }).ensureOutboundSip()
}
