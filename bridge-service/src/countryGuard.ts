import type { Request } from 'express'
import geoip from 'geoip-lite'
import {
  DEFAULT_STRIPE_BLOCKED_COUNTRIES,
  DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
  getCountryBlockingConfig,
} from './runtimeConfig.js'

function isPrivateIp(ip: string): boolean {
  if (!ip) return true
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.') || ip.startsWith('10.')) return true
  if (ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true
  return false
}

export function resolveRequestCountry(req: Request): string | undefined {
  const headerKeys = [
    'cf-ipcountry',
    'x-vercel-ip-country',
    'cloudfront-viewer-country',
    'x-country-code',
    'x-geo-country',
  ]
  for (const k of headerKeys) {
    const raw = req.headers[k]
    const code = (Array.isArray(raw) ? raw[0] : raw || '').trim().toUpperCase()
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') {
      return code
    }
  }

  const candidateIps: string[] = []
  for (const hKey of ['cf-connecting-ip', 'true-client-ip', 'x-forwarded-for', 'x-real-ip']) {
    const rawVal = req.headers[hKey]
    const strVal = Array.isArray(rawVal) ? rawVal.join(',') : rawVal || ''
    for (const part of strVal.split(',')) {
      const cleaned = part.trim().replace(/^::ffff:/i, '')
      if (cleaned) candidateIps.push(cleaned)
    }
  }
  const sockIp = (req.ip || req.socket?.remoteAddress || '').trim().replace(/^::ffff:/i, '')
  if (sockIp) candidateIps.push(sockIp)

  const cleanIp = candidateIps.find((ip) => !isPrivateIp(ip))
  if (!cleanIp) return undefined

  try {
    const hit = geoip.lookup(cleanIp)
    const code = hit?.country ? String(hit.country).trim().toUpperCase() : ''
    if (/^[A-Z]{2}$/.test(code)) return code
  } catch {
    // Non-fatal GeoIP lookup error
  }
  return undefined
}

export async function evaluateRelayCountryBlock(req: Request): Promise<
  | { allowed: true; country?: string }
  | { allowed: false; country: string; message: string }
> {
  const cfg = await getCountryBlockingConfig()
  if (!cfg.enabled || cfg.blockedCountries.length === 0) {
    return { allowed: true }
  }

  const country = resolveRequestCountry(req)
  if (!country) return { allowed: true }

  if (cfg.blockedCountries.includes(country)) {
    return {
      allowed: false,
      country,
      message: cfg.blockMessage || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE,
    }
  }

  return { allowed: true, country }
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderCountryBlockedHtml(message: string, countryCode: string): string {
  const safeMsg = escapeHtml(message || DEFAULT_STRIPE_COUNTRY_BLOCK_MESSAGE)
  const safeCode = escapeHtml(countryCode)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>Payment Method Unavailable</title>
  <style>
    body {
      background-color: #060b20;
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 20px;
      box-sizing: border-box;
    }
    .card {
      max-width: 460px;
      width: 100%;
      background: #0b1332;
      border: 1px solid rgba(248, 113, 113, 0.45);
      border-radius: 20px;
      padding: 28px 24px;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #fca5a5;
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(248, 113, 113, 0.35);
      border-radius: 999px;
      padding: 4px 12px;
      margin-bottom: 14px;
    }
    h1 {
      font-size: 18px;
      font-weight: 800;
      margin: 0 0 10px;
      color: #ffffff;
    }
    p {
      font-size: 14px;
      line-height: 1.55;
      color: #cbd5e1;
      margin: 0 0 20px;
    }
    button {
      background: #1e293b;
      color: #e2e8f0;
      border: 1px solid rgba(148, 163, 184, 0.3);
      border-radius: 10px;
      padding: 10px 18px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: #334155; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">Region Restricted (${safeCode})</div>
    <h1>Card Checkout Unavailable</h1>
    <p>${safeMsg}</p>
    <button type="button" onclick="window.history.back()">Return to Store</button>
  </div>
</body>
</html>`
}
