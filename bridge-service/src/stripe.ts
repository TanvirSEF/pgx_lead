import Stripe from 'stripe'
import { config } from './config.js'
import { getCachedRuntimeStripeConfig, syncRuntimeStripeConfig } from './runtimeConfig.js'

const stripeClients = new Map<string, Stripe>()

function isMatchingModeKey(key: string, mode?: 'test' | 'live'): boolean {
  if (!key) return false
  if (mode === 'test') return /^(sk|rk)_test_/.test(key)
  if (mode === 'live') return /^(sk|rk)_live_/.test(key)
  return true
}

function resolveStripeKeyForMode(mode?: 'test' | 'live', overrideSecretKey?: string): string {
  const override = String(overrideSecretKey || '').trim()
  if (override && isMatchingModeKey(override, mode)) {
    return override
  }

  const dbCfg = getCachedRuntimeStripeConfig()
  const defaultKey = config.stripeSecretKey
  const isDefaultTest = /^(sk|rk)_test_/.test(defaultKey)
  const isDefaultLive = /^(sk|rk)_live_/.test(defaultKey)

  if (mode === 'test') {
    if (dbCfg?.testSecretKey && isMatchingModeKey(dbCfg.testSecretKey, 'test')) return dbCfg.testSecretKey
    if (config.stripeTestSecretKey) return config.stripeTestSecretKey
    if (defaultKey && !isDefaultLive) return defaultKey
    throw new Error('Test/sandbox mode requested on Bridge 2, but STRIPE_TEST_SECRET_KEY is not configured.')
  }

  if (mode === 'live') {
    if (dbCfg?.liveSecretKey && isMatchingModeKey(dbCfg.liveSecretKey, 'live')) return dbCfg.liveSecretKey
    if (config.stripeLiveSecretKey) return config.stripeLiveSecretKey
    if (defaultKey && !isDefaultTest) return defaultKey
    throw new Error('Live mode requested on Bridge 2, but STRIPE_LIVE_SECRET_KEY (or live STRIPE_SECRET_KEY) is not configured.')
  }

  return (
    dbCfg?.liveSecretKey ||
    config.stripeLiveSecretKey ||
    defaultKey ||
    dbCfg?.testSecretKey ||
    config.stripeTestSecretKey ||
    ''
  )
}

export async function ensureStripeConfigForMode(mode?: 'test' | 'live', overrideSecretKey?: string): Promise<void> {
  if (overrideSecretKey && isMatchingModeKey(overrideSecretKey.trim(), mode)) return
  await syncRuntimeStripeConfig(false)
  try {
    resolveStripeKeyForMode(mode)
  } catch {
    await syncRuntimeStripeConfig(true)
  }
}

export function getStripeClient(mode?: 'test' | 'live', overrideSecretKey?: string): Stripe {
  const secretKey = resolveStripeKeyForMode(mode, overrideSecretKey)
  if (!secretKey) {
    throw new Error('Stripe Secret Key is not configured for PGX Leads Bridge.')
  }

  let client = stripeClients.get(secretKey)
  if (!client) {
    client = new Stripe(secretKey, {
      apiVersion: '2025-01-27.acacia' as any,
    })
    stripeClients.set(secretKey, client)
  }
  return client
}
