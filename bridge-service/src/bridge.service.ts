import { config } from './config.js'
import { ensureStripeConfigForMode, getStripeClient } from './stripe.js'
import {
  sanitizeOrderNumber,
  resolveCloakedLeadProduct,
  generateCloakedMetadata,
  sealRedirectUrl,
  type CloakedProduct,
} from './cloaking.js'

export interface InitiateCheckoutInput {
  merchantRefId: string
  resellerId?: string
  amount: number
  currency?: string
  orderId?: string
  customerEmail?: string
  customerName?: string
  successUrl?: string
  cancelUrl?: string
  mode?: 'test' | 'live'
  stripeSecretKey?: string
  threeDSMode?: 'any' | 'automatic'
}

export interface InitiateCheckoutResult {
  success: boolean
  sessionId: string
  checkoutUrl: string
  directUrl?: string | null
  cloakedProduct: {
    name: string
    sku: string
  }
}

export interface GatewaySettlementPayload {
  status?: 'succeeded' | 'failed'
  stripeSessionId?: string
  stripePaymentIntentId?: string
  stripeEventId: string
  merchantRefId: string
  resellerId: string
  orderId: string
  bridgeProfile: 'leads'
  grossAmount: number
  currency: string
  customerEmail?: string
  customerName?: string
  cloakedProductName?: string
  realProductName?: string
  failureReason?: string
  declineCode?: string
  metadata?: Record<string, any>
}

export class BridgeService {
  /**
   * Initiates a cloaked Stripe Checkout Session on Stripe Account #2 (pgxleads.shop)
   */
  async initiateCheckout(input: InitiateCheckoutInput): Promise<InitiateCheckoutResult> {
    const targetMode = input.mode === 'live' ? 'live' : input.mode === 'test' ? 'test' : undefined
    await ensureStripeConfigForMode(targetMode, input.stripeSecretKey)
    const stripe = getStripeClient(targetMode, input.stripeSecretKey)

    const unitAmountCents = Math.round(input.amount * 100)
    if (unitAmountCents < 50) {
      throw new Error('Transaction amount must be at least $0.50 USD equivalent.')
    }

    const currency = (input.currency || 'USD').toLowerCase()

    // 1. Sanitize order number to uniform 4 digits
    const { cleanOrderNum, displayProductName, oid } = sanitizeOrderNumber(input.orderId)

    // 2. Cloak against authentic B2B Lead catalog
    const cloakedItem: CloakedProduct = resolveCloakedLeadProduct(input.amount)

    // 3. Disguise metadata into innocuous short codes (cid, rid, oid, sku, cart_id)
    const cloakedMetadata = generateCloakedMetadata({
      merchantRefId: input.merchantRefId,
      resellerId: input.resellerId,
      oid,
      sku: cloakedItem.sku,
    })

    // 4. Cloak return URLs to this bridge service domain using opaque AES-GCM tokens
    const sealedSuccess = sealRedirectUrl(input.successUrl, config.redirectSecret)
    const sealedCancel = sealRedirectUrl(input.cancelUrl, config.redirectSecret)

    const cloakedSuccessUrl = `${config.bridgeBaseUrl}/api/gateway-bridge/return?status=success&session_id={CHECKOUT_SESSION_ID}&redir=${sealedSuccess}`
    const cloakedCancelUrl = `${config.bridgeBaseUrl}/api/gateway-bridge/return?status=cancel&redir=${sealedCancel}`

    // 5. Create Stripe Checkout Session with Dynamic Payment Methods (no hardcoded payment_method_types)
    const requestThreeDSecure: 'any' | 'automatic' = input.threeDSMode === 'automatic' ? 'automatic' : 'any'
    const sessionParams: Record<string, any> = {
      mode: 'payment',
      expires_at: Math.floor(Date.now() / 1000) + 60 * 60,
      payment_method_options: {
        card: {
          request_three_d_secure: requestThreeDSecure,
        },
      },
      line_items: [
        {
          price_data: {
            currency,
            product_data: {
              name: displayProductName,
              description: `Payment for ${displayProductName}`,
            },
            unit_amount: unitAmountCents,
          },
          quantity: 1,
        },
      ],
      metadata: cloakedMetadata,
      payment_intent_data: {
        description: displayProductName,
        metadata: cloakedMetadata,
      },
      customer_email: input.customerEmail || undefined,
      success_url: cloakedSuccessUrl,
      cancel_url: cloakedCancelUrl,
    }

    if (config.stripePaymentMethodConfiguration) {
      sessionParams.payment_method_configuration = config.stripePaymentMethodConfiguration
    }

    if (config.adaptivePricingEnabled) {
      sessionParams.adaptive_pricing = { enabled: true }
    }

    let session
    try {
      session = await stripe.checkout.sessions.create(sessionParams as any)
    } catch (err: any) {
      const param = String(err?.param || err?.raw?.param || '')
      const msg = String(err?.message || '')
      if (sessionParams.adaptive_pricing && (param === 'adaptive_pricing' || /adaptive_pricing/i.test(msg))) {
        console.warn(`[PGX Leads Bridge] Stripe rejected adaptive_pricing (${msg}); retrying without adaptive_pricing override.`)
        const fallbackParams = { ...sessionParams }
        delete fallbackParams.adaptive_pricing
        session = await stripe.checkout.sessions.create(fallbackParams as any)
      } else {
        throw err
      }
    }

    console.log(
      `[PGX Leads Bridge] Created session ${session.id} for client ${input.merchantRefId} ($${input.amount} ${currency.toUpperCase()}) [Item: ${cloakedItem.name} | SKU: ${cloakedItem.sku} | 3DS: ${requestThreeDSecure}]`
    )

    const encodedStripeUrl = session.url ? Buffer.from(session.url).toString('base64url') : ''
    const cloakedCheckoutUrl = `${config.bridgeBaseUrl}/api/gateway-bridge/pay?s=${encodedStripeUrl}`

    return {
      success: true,
      sessionId: session.id,
      checkoutUrl: cloakedCheckoutUrl,
      directUrl: session.url,
      cloakedProduct: {
        name: cloakedItem.name,
        sku: cloakedItem.sku,
      },
    }
  }

  /**
   * Forwards a verified Stripe payment settlement event from Account #2 to PGX Gateway
   */
  async forwardSettlementToGateway(payload: GatewaySettlementPayload): Promise<boolean> {
    const targetEndpoint = `${config.pgxGatewayUrl}/api/v1/webhooks/gateway-settle`

    try {
      console.log(`[PGX Leads Bridge] Forwarding settlement to PGX Gateway: ${targetEndpoint} for session ${payload.stripeSessionId}`)

      const res = await fetch(targetEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gateway-bridge-secret': config.gatewayBridgeSecret,
        },
        body: JSON.stringify(payload),
      })

      if (!res.ok) {
        const errorText = await res.text()
        console.error(`[PGX Leads Bridge] PGX Gateway settlement failed with HTTP ${res.status}: ${errorText}`)
        return false
      }

      const resData = await res.json()
      console.log(`[PGX Leads Bridge] PGX Gateway credited transaction successfully:`, resData)
      return true
    } catch (err: any) {
      console.error(`[PGX Leads Bridge] Failed to dispatch settlement to PGX Gateway: ${err.message}`)
      return false
    }
  }

  /**
   * Queries Stripe directly for a Checkout Session's current payment/failure status
   */
  async getSessionStatus(sessionId: string, overrideSecretKey?: string) {
    const modeHint = sessionId.startsWith('cs_live_') ? 'live' : sessionId.startsWith('cs_test_') ? 'test' : undefined
    await ensureStripeConfigForMode(modeHint, overrideSecretKey)
    const stripe = getStripeClient(modeHint, overrideSecretKey)

    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['payment_intent', 'payment_intent.latest_charge'],
    })

    const pi =
      typeof session.payment_intent === 'object' && session.payment_intent !== null
        ? (session.payment_intent as any)
        : null
    const latestCharge =
      pi && typeof pi.latest_charge === 'object' && pi.latest_charge !== null
        ? (pi.latest_charge as any)
        : null
    const lastErr = pi?.last_payment_error
    const outcome = latestCharge?.outcome
    const isRadarBlocked =
      outcome?.type === 'blocked' ||
      outcome?.type === 'manual_review' ||
      Boolean(latestCharge?.failure_code && /fraud|block/i.test(String(latestCharge.failure_code)))
    const hasChargeFailure = latestCharge?.status === 'failed' && Boolean(latestCharge?.failure_code || latestCharge?.failure_message)
    const hasPaymentError = Boolean(lastErr) || isRadarBlocked || hasChargeFailure

    const failureReason =
      lastErr?.message ||
      latestCharge?.failure_message ||
      (isRadarBlocked ? outcome?.seller_message || 'Payment blocked by Stripe risk filter' : undefined) ||
      (session.status === 'expired' ? 'Checkout session expired without payment' : undefined)
    const declineCode =
      lastErr?.decline_code ||
      lastErr?.code ||
      latestCharge?.failure_code ||
      (isRadarBlocked ? outcome?.reason || 'blocked' : undefined) ||
      (session.status === 'expired' ? 'checkout.session.expired' : undefined)

    return {
      sessionId: session.id,
      sessionStatus: session.status,
      paymentStatus: session.payment_status,
      paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : pi?.id,
      paymentIntentStatus: pi?.status || null,
      hasPaymentError,
      failureReason,
      declineCode,
      grossAmount: (session.amount_total || 0) / 100,
      currency: (session.currency || 'USD').toUpperCase(),
      customerEmail:
        session.customer_details?.email ||
        session.customer_email ||
        pi?.receipt_email ||
        latestCharge?.billing_details?.email ||
        undefined,
      customerName:
        session.customer_details?.name ||
        latestCharge?.billing_details?.name ||
        undefined,
    }
  }
}

export const bridgeService = new BridgeService()
