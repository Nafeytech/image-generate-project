// Currency conversion to EUR for the Finance + Supply Chain dashboards.
//
// Each Shopify store reports in its own native currency (Luna Mae AUD,
// Monta Living GBP, Refined Amsterdam EUR, etc.). Without conversion,
// summing subtotal_price across stores produces nonsense — "€51k
// delivered" is really AUD 51k ≈ €31k. This module fixes that at the
// aggregation step.
//
// Source of rates: https://api.frankfurter.dev/v1 — free, unlimited,
// based on ECB midpoint rates, no API key needed. (The legacy
// api.frankfurter.app domain still serves a 301 → frankfurter.dev,
// which undici's request() does not follow; talking to the new host
// directly avoids that and keeps the live fetch working.)
//
// Rates are looked up per ORDER DATE (not per dashboard render),
// matching how Shopify Analytics computes its EUR-converted reports:
// each order is converted using the FX rate of the day it was placed,
// not today's spot rate. Cached in-process per date for the lifetime
// of the process so a 30-day window costs at most 30 historical
// fetches the first time it renders.
//
// Rate convention: rates[code] = "1 EUR = N units of <code>". So
// converting FROM <code> TO EUR is `amount / rates[code]`.

import { request } from 'undici';

const LIVE_TTL_MS = 24 * 60 * 60 * 1000;

// Approximate snapshot — refreshed manually when these drift more
// than ~5%. Used only when the live fetch fails (offline boot,
// network blip). Never the primary source.
const FALLBACK_RATES = {
  EUR: 1.0,
  USD: 1.10,
  GBP: 0.86,
  AUD: 1.66,
  CAD: 1.50,
  NZD: 1.78,
  CHF: 0.96,
  SEK: 11.50,
  NOK: 11.65,
  DKK: 7.45,
  JPY: 165,
};

// In-process cache keyed by 'latest' or 'YYYY-MM-DD'. Each entry is
// { rates, fetchedAt }. Historical entries never expire (the past
// can't change); 'latest' obeys the 24h TTL.
const rateCache = new Map();
let warnedMissing = new Set();

// Returns rates for a given date (YYYY-MM-DD) or for "today" if no
// date is supplied. Falls back to FALLBACK_RATES on any error.
//
// Frankfurter handles weekends/holidays automatically — querying a
// non-trading-day URL returns the previous business day's close, so
// we never have to guess which date to ask for.
export async function getRates(date) {
  const key = date || 'latest';
  const cached = rateCache.get(key);
  if (cached) {
    if (key !== 'latest') return cached.rates;            // historical never expires
    if (Date.now() - cached.fetchedAt < LIVE_TTL_MS) return cached.rates;
  }
  const url = key === 'latest'
    ? 'https://api.frankfurter.dev/v1/latest?base=EUR'
    : `https://api.frankfurter.dev/v1/${key}?base=EUR`;
  try {
    const res = await request(url, {
      headersTimeout: 5000,
      bodyTimeout: 5000,
    });
    if (res.statusCode === 200) {
      const json = JSON.parse(await res.body.text());
      if (json && json.rates && typeof json.rates === 'object') {
        const rates = { EUR: 1.0, ...json.rates };
        rateCache.set(key, { rates, fetchedAt: Date.now() });
        return rates;
      }
    }
    res.body?.dump?.();
  } catch (err) {
    console.warn(`[currency] frankfurter.dev fetch failed for '${key}' (${err.message}) — using fallback rates`);
  }
  return FALLBACK_RATES;
}

// Convenience: precompute a Map of rates for many dates in parallel-
// ish-but-friendly fashion. Used by aggregators that loop over many
// orders so each order lookup is a synchronous Map.get afterwards.
//
// Sequential to keep the rate-limit footprint friendly; frankfurter
// has no documented per-IP cap but we don't need to push it. Each
// call is ~100ms, so a 30-day window finishes in <4s the first time
// and is instant on every subsequent render.
export async function getRatesForDates(dates) {
  const out = new Map();
  const unique = [...new Set(dates.filter(Boolean))];
  for (const d of unique) {
    out.set(d, await getRates(d));
  }
  return out;
}

// Convert `amount` from `fromCurrency` to EUR using `rates`. Pure;
// always returns a number. Logs a warning once per unknown currency
// per process so the operator notices missing data instead of seeing
// silently inflated totals.
export function toEur(amount, fromCurrency, rates) {
  if (!Number.isFinite(amount)) return 0;
  if (!fromCurrency) return amount; // assume EUR if missing
  const code = String(fromCurrency).toUpperCase();
  if (code === 'EUR') return amount;
  const rate = rates?.[code];
  if (!Number.isFinite(rate) || rate <= 0) {
    if (!warnedMissing.has(code)) {
      warnedMissing.add(code);
      console.warn(
        `[currency] no rate for '${code}' — treating 1:1 with EUR (totals will be inflated for this currency until a rate is provided).`,
      );
    }
    return amount;
  }
  return amount / rate;
}

// Test-only: clear the in-process cache + missing-warning set so
// fresh fetches can be observed.
export function _resetForTests() {
  rateCache.clear();
  warnedMissing = new Set();
}
