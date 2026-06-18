// Posts a batched supplier quote request to a per-store Slack channel via
// chat.postMessage. One global SLACK_BOT_TOKEN authenticates all stores;
// each store's config.json carries its own channelId.

const SLACK_API = 'https://slack.com/api';

// Hardcoded for now; if these ever differ per store, move to
// storeConfig.slack.recipientUserId / storeConfig.slack.launchSheetUrl
// and thread through buildMessage.
const QUOTE_RECIPIENT_USER_ID = 'U0AHDBV06LD';
const LAUNCH_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1s2HtJ9HKY0NiIciJgx2_9KluXw7TQVXISQNQbVBFtAg/edit?gid=2031697628#gid=2031697628';

export async function sendQuoteRequest(storeConfig, products) {
  if (!process.env.SLACK_BOT_TOKEN || !storeConfig?.slack?.channelId) {
    throw new Error('Slack not configured for this store');
  }
  if (!Array.isArray(products) || products.length === 0) {
    throw new Error('No products to send');
  }

  const text = buildMessage(products, storeConfig.name);
  let res;
  try {
    res = await fetch(`${SLACK_API}/chat.postMessage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: storeConfig.slack.channelId,
        text,
        mrkdwn: true,
      }),
    });
  } catch (err) {
    throw new Error(`Slack API unreachable: ${err.message}`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Slack returned a non-JSON response (HTTP ${res.status})`);
  }

  if (data.ok) {
    return { channelId: storeConfig.slack.channelId, ts: data.ts };
  }

  throw new Error(translateSlackError(data.error));
}

export function buildMessage(products, storeName = '') {
  const lines = [
    `Hey <@${QUOTE_RECIPIENT_USER_ID}>,`,
    '',
    `Here are ${products.length} new products for which we'd like to receive a quote:`,
    '',
  ];
  for (const p of products) {
    const url = String(p?.competitorUrl || '').trim();
    const title = String(p?.title || '').trim() || '(untitled)';
    const safeTitle = escapeMrkdwnLabel(title);
    lines.push(url ? `• <${url}|${safeTitle}>` : `• ${safeTitle}`);
  }
  const safeStoreName = escapeMrkdwnLabel(String(storeName || '').trim());
  lines.push(
    '',
    `Could you fill in the info in the <${LAUNCH_SHEET_URL}|launch sheet> under the "${safeStoreName}" tab?`,
    '',
    'Thanks!',
  );
  return lines.join('\n');
}

function translateSlackError(code) {
  switch (code) {
    case 'channel_not_found':
      return 'Bot is not invited to the channel, or channel ID is incorrect';
    case 'not_in_channel':
      return 'Bot is not invited in the channel — invite it with /invite @{bot-name}';
    case 'invalid_auth':
    case 'not_authed':
      return 'SLACK_BOT_TOKEN is missing or invalid';
    case 'missing_scope':
      return 'Bot is missing the chat:write scope';
    default:
      return `Slack error: ${code || 'unknown'}`;
  }
}

// Slack mrkdwn link labels are escaped so &, <, > don't break the syntax.
function escapeMrkdwnLabel(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
