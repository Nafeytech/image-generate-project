// Google Ads metrics — placeholder. The Finance dashboard's "Ad Spend",
// "ROAS", "CPA", "Impressions", "Clicks" cards all surface null while
// this module returns nulls; the UI shows "—" / "Connect Google Ads to
// enable" in muted text instead of zeroes (which would look like real
// data).
//
// To wire up real numbers later:
//   1. Install Google Ads API client (e.g. google-ads-api npm package)
//      and add a refresh-token flow per advertiser account.
//   2. Per store, add a googleAds block to config.json:
//        "googleAds": { "customerId": "123-456-7890" }
//      and a per-prefix env var pair, e.g.
//        SHOPIFY_STORE_1_GOOGLE_ADS_CUSTOMER_ID=...
//        GOOGLE_ADS_DEVELOPER_TOKEN=... (one global)
//        GOOGLE_ADS_OAUTH_REFRESH_TOKEN=... (one global)
//   3. Replace the stub bodies below with real GAQL queries and return
//      the same { adSpend, impressions, clicks, conversions } shape.
//      finance-aggregator already wires roas / cpa / netProfit on top
//      of those four numbers, so no aggregator changes are needed when
//      the placeholders go live.
//   4. Add a per-store + per-period cache layer if the API call is
//      expensive (Google Ads quotas are per-developer-token).
//
// Period bounds passed in are JS Date objects (UTC start of from-day
// and end-of-period).

export async function getAdsMetrics(/* { storeConfig, from, to } */) {
  return {
    adSpend: null,
    impressions: null,
    clicks: null,
    conversions: null,
    pending: true,
  };
}

// True when the placeholder is in effect. The aggregator branches on
// this to decide whether to populate roas / cpa / netProfit fields.
export function isAdsPlaceholder() {
  return true;
}
