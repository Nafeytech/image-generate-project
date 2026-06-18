// Handler: Delayed Orders Alert (per-store routing)
//
// Posts a daily Slack digest of orders past their per-status delay
// threshold — but routes each store to its own channel so the
// Luna-Mae #supply-chain channel doesn't get Monta-Living orders and
// vice versa. Threshold logic matches the dashboard:
//   pending          > 5 days
//   info_received    > 5 days
//   in_transit       > 10 days
//
// Stores without a Parcel Panel API key never reach this handler —
// supply-chain-aggregator filters them out before we ever see the
// data. Stores WITH a key but without a routing entry in the
// automation config get skipped at post time (silent, logged).
//
// Smart-silent: a configured store with zero delayed orders does
// not post. No "everything is on track" noise.
//
// Config shape (single slot `routing`):
//   {
//     "luna-mae":     { "channel": "C123", "tag_users": ["U1", "U2"] },
//     "monta-living": { "channel": "C321", "tag_users": ["U3"] }
//   }

import { postBroadcast } from "../slack-broadcast.js";
import { buildSupplyChainReport } from "../../supply-chain-aggregator.js";

// Local mention helper — diverges from slack-broadcast.js's default:
// when no users are selected we return an empty string instead of
// falling back to @everyone, so the operator can opt out of pinging
// the whole channel. Caller decides whether to render the line at all.
function tagsLine(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return "";
  const valid = userIds.filter((u) => typeof u === "string" && /^[UW][A-Z0-9]+$/.test(u));
  if (valid.length === 0) return "";
  return valid.map((id) => `<@${id}>`).join(" ");
}

const SCAN_PERIOD = "60d";

const SECTION_HEADINGS = {
  pending: "Orders pending past their due date ⚠️",
  info_received: "Orders on info-received past their due date ⚠️",
  in_transit: "Orders in-transit past their due date ⚠️",
};
const SECTION_ORDER = ["pending", "info_received", "in_transit"];

export const configSchema = [
  {
    key: "routing",
    label: "Per-store routing",
    type: "delayed_orders_per_store",
    required: true,
    description:
      "For each store with Parcel Panel, pick the Slack channel and the people to @-mention. " +
      "Stores left without a channel are skipped at run time — no broadcast goes out for them.",
  },
];

export async function run({ automation } = {}) {
  const routing =
    automation?.config?.routing &&
    typeof automation.config.routing === "object" &&
    !Array.isArray(automation.config.routing)
      ? automation.config.routing
      : {};

  // One Supply Chain query for the full window, then we slice it
  // per-store. Cheaper than fanning out N separate aggregator calls
  // and keeps the "delayed" criterion consistent with the dashboard.
  const report = await buildSupplyChainReport({
    storeScope: "all",
    period: SCAN_PERIOD,
    delayedOnly: false,
  });
  if (!report.ok) {
    throw new Error(`Supply Chain report unavailable: ${report.error}`);
  }

  // Group: { storeSlug: { name, sections: { pending: [{number, url}], … } } }
  // We keep tracking URL alongside the order number so the Slack
  // message can render each as a clickable link to Parcel Panel /
  // carrier. Orders without a tracking URL fall back to plain text.
  const byStore = new Map();
  for (const o of report.orders || []) {
    if (!o.delayed) continue;
    if (!SECTION_HEADINGS[o.status]) continue; // only the 3 buckets with a delay rule
    const slug = o.storeSlug;
    if (!byStore.has(slug)) {
      byStore.set(slug, { name: o.storeName || slug, sections: {} });
    }
    const sections = byStore.get(slug).sections;
    if (!sections[o.status]) sections[o.status] = [];
    sections[o.status].push({
      number: o.orderNumber || `#${o.id}`,
      url: o.trackingUrl || null,
    });
  }

  const results = { posted: [], skipped: [], failed: [] };

  for (const [slug, { name, sections }] of byStore) {
    const routeCfg = routing[slug];
    const channel = routeCfg?.channel;
    if (!channel) {
      results.skipped.push({ slug, reason: "no-channel-configured" });
      continue;
    }
    const sectionsWithData = SECTION_ORDER.filter(
      (s) => Array.isArray(sections[s]) && sections[s].length > 0,
    );
    if (sectionsWithData.length === 0) {
      // Configured store, no delayed orders — silent skip.
      results.skipped.push({ slug, reason: "no-delayed" });
      continue;
    }

    const tagUsers = Array.isArray(routeCfg.tag_users) ? routeCfg.tag_users : [];
    const mention = tagsLine(tagUsers);

    // Format:
    //   📦 <Store> — Delayed Orders ⚠️
    //
    //   <section heading> ⚠️
    //   #1070, #1067, …
    //
    //   <section heading> ⚠️
    //   #14490, #14447, …
    //
    //   <tags>            ← only if specific users configured
    const blocks = [];
    blocks.push(`📦 *${name} — Delayed Orders* ⚠️`);
    for (const status of sectionsWithData) {
      const formatted = sections[status].map((entry) =>
        entry.url ? `<${entry.url}|${entry.number}>` : entry.number,
      ).join(", ");
      blocks.push(`${SECTION_HEADINGS[status]}\n${formatted}`);
    }
    if (mention) blocks.push(mention);
    const text = blocks.join("\n\n");

    try {
      await postBroadcast({
        channel,
        text,
        username: "Supply Chain Assistant",
        iconEmoji: ":package:",
      });
      const totalOrders = sectionsWithData.reduce(
        (acc, s) => acc + sections[s].length,
        0,
      );
      results.posted.push({ slug, channel, orders: totalOrders });
    } catch (err) {
      results.failed.push({ slug, channel, error: err.message });
    }
  }

  if (results.posted.length === 0 && results.failed.length === 0) {
    return {
      message:
        results.skipped.length === 0
          ? "No delayed orders in any tracked store — skipped post."
          : `No actionable posts (${results.skipped.length} store(s) skipped: ${results.skipped.map((s) => `${s.slug} (${s.reason})`).join(", ")}).`,
      skipped: true,
      results,
    };
  }
  return {
    message: [
      results.posted.length
        ? `Posted to ${results.posted.length} store channel(s): ${results.posted.map((p) => `${p.slug}=${p.orders} orders`).join(", ")}`
        : "",
      results.failed.length
        ? `${results.failed.length} failure(s): ${results.failed.map((f) => `${f.slug} (${f.error})`).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join(" · "),
    results,
  };
}
