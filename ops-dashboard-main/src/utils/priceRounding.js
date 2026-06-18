// Psychological price rounding strategy `psych_x4_x9_95`:
// every Shopify price ends in a euro digit of 4 or 9 followed by .95 cents.
// Valid prices are 4.95, 9.95, 14.95, 19.95, 24.95, 29.95, ...
// (anchored at 4.95, stepped by 5.00).
//
// All math is done in integer cents to avoid floating-point traps in the
// tie-break case (e.g. 12.45 - 9.95 vs. 14.95 - 12.45 must compare equal).

const ANCHOR_CENTS = 495;       // 4.95
const STEP_CENTS = 500;         // 5.00
const MIN_CENTS = ANCHOR_CENTS; // hard floor — we never go below 4.95

export function roundToPsychPrice(price) {
  if (!Number.isFinite(price) || price <= 0) return MIN_CENTS / 100;

  const cents = Math.round(price * 100);
  if (cents <= MIN_CENTS) return MIN_CENTS / 100;

  const offset = cents - ANCHOR_CENTS;
  const lowerN = Math.floor(offset / STEP_CENTS);
  const lowerCents = ANCHOR_CENTS + lowerN * STEP_CENTS;
  const upperCents = lowerCents + STEP_CENTS;

  const distLower = cents - lowerCents;
  const distUpper = upperCents - cents;

  // Strictly closer wins; on a tie, round up (per spec).
  const chosen = distLower < distUpper ? lowerCents : upperCents;
  return chosen / 100;
}
