// Claude Sonnet 4.6 pricing (USD per 1M tokens). Includes prompt-caching
// surcharges/discounts so a usage object with cache_creation_input_tokens
// and cache_read_input_tokens is costed correctly — content-generator
// caches each store's tone.md as the system prompt, so cache hits are
// the dominant input cost on a typical run.
//
// Reference (verify against the live model card if rates change):
//   input             $3.00 / M
//   output           $15.00 / M
//   cache write       $3.75 / M  (1.25× input)
//   cache read        $0.30 / M  (0.10× input)

export const CLAUDE_SONNET_46_PRICING = {
  input: 3.00,
  output: 15.00,
  cacheWrite: 3.75,
  cacheRead: 0.30,
};

// Compute USD cost for a single Anthropic Messages API response's `usage`
// block. Missing / null fields are treated as zero so non-cached calls
// (collection-resolver, type-detector) and cached calls (content-generator
// with system: cache_control) both land on the same code path.
export function calculateCost(usage, pricing = CLAUDE_SONNET_46_PRICING) {
  if (!usage) return 0;
  const tokens = usageToTokenCounts(usage);
  return (
    (tokens.input      / 1_000_000) * pricing.input +
    (tokens.output     / 1_000_000) * pricing.output +
    (tokens.cacheWrite / 1_000_000) * pricing.cacheWrite +
    (tokens.cacheRead  / 1_000_000) * pricing.cacheRead
  );
}

// Normalises a usage object (whatever shape the SDK returns) to the four
// numeric token counts we accumulate per run. Returns zeros for absent
// fields rather than NaN so summing across calls is safe.
export function usageToTokenCounts(usage) {
  const u = usage || {};
  return {
    input: Number(u.input_tokens) || 0,
    output: Number(u.output_tokens) || 0,
    cacheWrite: Number(u.cache_creation_input_tokens) || 0,
    cacheRead: Number(u.cache_read_input_tokens) || 0,
  };
}

// In-place accumulator for a per-run total. Caller owns the totals
// object: { input, output, cacheWrite, cacheRead, costUSD }.
export function addUsage(totals, usage) {
  const t = usageToTokenCounts(usage);
  totals.input += t.input;
  totals.output += t.output;
  totals.cacheWrite += t.cacheWrite;
  totals.cacheRead += t.cacheRead;
  totals.costUSD += calculateCost(usage);
  return totals;
}

export function emptyTotals() {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, costUSD: 0 };
}
