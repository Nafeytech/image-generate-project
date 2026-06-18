// Slack helper for team-wide automation broadcasts. Different from
// slack-notifier.js (which handles per-store quote requests) in two
// ways:
//  1. Channel comes from a top-level env var, not a store config.
//  2. Each broadcast can override the bot's username + icon_emoji
//     per message so the "From" name reads "Appointment Setter",
//     "Invoice Reminder", or "Payroll Assistant" — same Slack app,
//     different personas.
//
// The Slack Web API permits username/icon_emoji overrides on
// chat.postMessage when the app has the chat:write.customize scope.
// If the scope is missing, Slack silently ignores the override and
// posts as the default app name — not a crash, just a graceful
// degradation (we still log success).

const SLACK_API = "https://slack.com/api";

// Build the @-mention prefix for an automation message. If the
// operator picked specific users in the "Tag people" multi-select
// they get @-mentioned by ID; otherwise we fall back to <!everyone>
// (Slack's special token for the @everyone channel mention).
export function mentionString(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return "<!everyone>";
  const cleaned = userIds.filter((u) => typeof u === "string" && /^[UW][A-Z0-9]+$/.test(u));
  if (cleaned.length === 0) return "<!everyone>";
  return cleaned.map((id) => `<@${id}>`).join(" ");
}

export async function postBroadcast({ channel, text, username, iconEmoji, blocks }) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) {
    throw new Error("SLACK_BOT_TOKEN not set");
  }
  if (!channel) {
    throw new Error("channel is required (set the matching SLACK_CHANNEL_* env var)");
  }
  if (!text && !blocks) {
    throw new Error("either text or blocks is required");
  }

  const body = { channel, text };
  if (username) body.username = username;
  if (iconEmoji) body.icon_emoji = iconEmoji;
  if (blocks) body.blocks = blocks;
  // Suppress link previews + media unfurls. The automation digests
  // (delayed-orders, payday, etc.) frequently include 20+ tracking
  // URLs or admin links — without this, Slack would attach a card
  // for every one, drowning the actual content. Operator can always
  // click the link explicitly if they want a preview.
  body.unfurl_links = false;
  body.unfurl_media = false;

  const res = await fetch(`${SLACK_API}/chat.postMessage`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data?.ok) {
    throw new Error(`Slack postMessage failed: ${data?.error || `HTTP ${res.status}`}`);
  }
  return { channel: data.channel, ts: data.ts };
}
