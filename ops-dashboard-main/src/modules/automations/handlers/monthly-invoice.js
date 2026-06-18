// Handler: Monthly Invoice Reminder
//
// Posts the same reminder body to every Slack channel the operator
// picked in the Automations UI. Channels are stored as an array under
// automation.config.channels — the UI exposes a multi-select so the
// operator can fan out to as many channels as needed in one
// automation, instead of duplicating the row.

import { postBroadcast, mentionString } from "../slack-broadcast.js";

const RECIPIENT_EMAIL = "velogoodsretail@gmail.com";

export const configSchema = [
  {
    key: "channels",
    label: "Slack channels",
    type: "slack_channel_multi",
    required: true,
    description: "Pick one or more channels to broadcast the invoice reminder.",
  },
  {
    key: "tag_users_by_channel",
    label: "Tag people per channel",
    type: "slack_user_multi_per_channel",
    dependsOn: "channels",
    required: false,
    description: "Pick which workspace members to @-mention in each channel. Falls back to @everyone for channels with no users selected.",
  },
];

export async function run({ automation } = {}) {
  const channels = Array.isArray(automation?.config?.channels)
    ? automation.config.channels.filter((c) => typeof c === "string" && c.length > 0)
    : [];

  if (channels.length === 0) {
    throw new Error("No Slack channels configured — pick channels in the Automations tab.");
  }

  // Per-channel user-tag map. Storage shape:
  //   { "C01ABC": ["U001", "U002"], "C02DEF": [] }
  // Channels without a list (or with an empty list) fall back to
  // @everyone via mentionString. The map may carry stale entries for
  // channels the operator has since un-picked — those are ignored
  // (we only iterate `channels`).
  const byChannel =
    automation?.config?.tag_users_by_channel &&
    typeof automation.config.tag_users_by_channel === "object" &&
    !Array.isArray(automation.config.tag_users_by_channel)
      ? automation.config.tag_users_by_channel
      : {};

  const posted = [];
  const failures = [];

  for (const channel of channels) {
    const usersForThis = Array.isArray(byChannel[channel]) ? byChannel[channel] : [];
    const mention = mentionString(usersForThis);
    const text = [
      `Hey ${mention} 🔔  Friendly monthly reminder:`,
      "",
      `please send this month's invoice to *${RECIPIENT_EMAIL}*.`,
      "",
      "Make sure the invoice covers the full previous month, includes your invoice number, and lists everything itemised so accounting can process it without back-and-forth. Thanks! 🙏",
    ].join("\n");
    try {
      await postBroadcast({
        channel,
        text,
        username: "Invoice Reminder",
        iconEmoji: ":bell:",
      });
      posted.push(channel);
    } catch (err) {
      failures.push(`${channel}: ${err.message}`);
    }
  }

  if (!posted.length) {
    throw new Error(`All channels failed: ${failures.join(" | ")}`);
  }
  return {
    message:
      `Posted to ${posted.length}/${channels.length} channel(s)` +
      (failures.length ? ` — failures: ${failures.join(" | ")}` : ""),
    posted,
    failures,
  };
}
