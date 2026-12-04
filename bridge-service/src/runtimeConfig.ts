import { config } from './config.js'

export interface RuntimeBridgeStripeConfig {
  testSecretKey: string
  testWebhookSecret: string
  liveSecretKey: string
  liveWebhookSecret: string
}

let cachedDbConfig: RuntimeBridgeStripeConfig | null = null
let cachedAt = 0
const CACHE_TTL_MS = 60_000

export function getCachedRuntimeStripeConfig(): RuntimeBridgeStripeConfig | null {
  return cachedDbConfig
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
    }
    if (data?.success && data.stripe) {
      cachedDbConfig = {
        testSecretKey: String(data.stripe.testSecretKey || '').trim(),
        testWebhookSecret: String(data.stripe.testWebhookSecret || '').trim(),
        liveSecretKey: String(data.stripe.liveSecretKey || '').trim(),
        liveWebhookSecret: String(data.stripe.liveWebhookSecret || '').trim(),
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
