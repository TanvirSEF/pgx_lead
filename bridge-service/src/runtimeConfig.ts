import { config } from './config.js'

export const DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE =
  'Your country is not approved to use Stripe for credit card payments. Please ask host for another payment method.'

export const DEFAULT_STRIPE_BLOCKED_COUNTRIES: readonly string[] = [
  'EC', 'CU', 'IR', 'KP', 'SY', 'RU', 'BY', 'AF', 'IQ', 'YE', 'LY', 'SD', 'SS', 'SO',
  'MM', 'ZW', 'CF', 'CD', 'CG', 'ER', 'ML', 'NE', 'BF', 'BI', 'TD', 'GN', 'GW', 'LR',
  'SL', 'VE', 'BO', 'PY', 'GT', 'HN', 'NI', 'SV', 'HT', 'GY', 'SR', 'BZ', 'JM', 'DO',
  'NG', 'GH', 'CM', 'CI', 'SN', 'TG', 'BJ', 'PK', 'BD', 'NP', 'LK', 'UZ', 'TM', 'TJ',
  'KG', 'KH', 'LA', 'MV',
]

export interface RuntimeBridgeStripeConfig {
  testSecretKey: string
  testWebhookSecret: string
  liveSecretKey: string
  liveWebhookSecret: string
}

export interface RuntimeStripeCountryBlockingConfig {
  enabled: boolean
  blockedCountries: string[]
  blockMessage: string
}

let cachedDbConfig: RuntimeBridgeStripeConfig | null = null
let cachedCountryBlocking: RuntimeStripeCountryBlockingConfig = {
  enabled: true,
  blockedCountries: [...DEFAULT_STRIPE_BLOCKED_COUNTRIES],
  blockMessage: DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
}
let cachedAt = 0
const CACHE_TTL_MS = 60_000

export function getCachedRuntimeStripeConfig(): RuntimeBridgeStripeConfig | null {
  return cachedDbConfig
}

export async function getCountryBlockingConfig(): Promise<RuntimeStripeCountryBlockingConfig> {
  await syncRuntimeStripeConfig(false)
  return cachedCountryBlocking
}

export async function syncRuntimeStripeConfig(force = false): Promise<RuntimeBridgeStripeConfig | null> {
  const now = Date.now()
  if (!force && cachedDbConfig && now - cachedAt < CACHE_TTL_MS) {
    return cachedDbConfig
  }

  const secret = config.gatewayBridgeSecret.trim()
  const baseUrl = config.pgxGatewayUrl.trim().replace(/\/+$/, '')
  if (!secret || !baseUrl || !config.bridgeProfile) {
    return cachedDbConfig
  }

  try {
    const endpoint = `${baseUrl}/api/v1/webhooks/bridge-stripe-config/${encodeURIComponent(config.bridgeProfile)}`
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'x-gateway-bridge-secret': secret,
      },
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) {
      return cachedDbConfig
    }

    const data = (await res.json()) as {
      success?: boolean
      stripe?: Partial<RuntimeBridgeStripeConfig>
      stripeCountryBlocking?: Partial<RuntimeStripeCountryBlockingConfig>
    }
    if (data?.success && data.stripe) {
      cachedDbConfig = {
        testSecretKey: String(data.stripe.testSecretKey || '').trim(),
        testWebhookSecret: String(data.stripe.testWebhookSecret || '').trim(),
        liveSecretKey: String(data.stripe.liveSecretKey || '').trim(),
        liveWebhookSecret: String(data.stripe.liveWebhookSecret || '').trim(),
      }
      if (data.stripeCountryBlocking) {
        const list = Array.isArray(data.stripeCountryBlocking.blockedCountries)
          ? data.stripeCountryBlocking.blockedCountries
              .map((c) => String(c || '').trim().toUpperCase())
              .filter((c) => /^[A-Z]{2}$/.test(c))
          : [...DEFAULT_STRIPE_BLOCKED_COUNTRIES]
        cachedCountryBlocking = {
          enabled: data.stripeCountryBlocking.enabled !== false,
          blockedCountries: list,
          blockMessage:
            String(data.stripeCountryBlocking.blockMessage || '').trim() ||
            DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
        }
      }
      cachedAt = now
    }
  } catch {
    // Keep last known good cache if gateway pull momentarily fails
  }

  return cachedDbConfig
}

export function getCombinedWebhookSecrets(envSecrets: string[]): string[] {
  const dbSecrets = cachedDbConfig
    ? [cachedDbConfig.liveWebhookSecret, cachedDbConfig.testWebhookSecret].filter(Boolean)
    : []
  return Array.from(new Set([...envSecrets, ...dbSecrets].filter(Boolean)))
}
