// Handler: Weekly Meeting
//
// Creates three Zoom meetings (Customer Service, Product Listing,
// Supply Chain) and posts their join links to the configured Slack
// channel as "Appointment Setter". Channel comes from
// automation.config.channel (set via the Automations UI), not env.

import { createMeetings } from "../zoom-client.js";
import { postBroadcast, mentionString } from "../slack-broadcast.js";

const TOPICS = ["Customer Service", "Product Listing", "Supply Chain"];

// Slots the operator must fill in via the UI dropdowns.
export const configSchema = [
  {
    key: "channel",
    label: "Slack channel",
    type: "slack_channel",
    required: true,
    description: "Where to post the weekly Zoom links.",
  },
  {
    key: "tag_users",
    label: "Tag people",
    type: "slack_user_multi",
    required: false,
    description: "Workspace members to @-mention. Falls back to @everyone if empty.",
  },
];

export async function run({ automation } = {}) {
  const channel = automation?.config?.channel;
  if (!channel) {
    throw new Error("No Slack channel configured — pick one in the Automations tab.");
  }

  const meetings = await createMeetings(TOPICS);
  const mention = mentionString(automation?.config?.tag_users);

  // Slack link format: <URL|Display text> renders the display text as
  // a clickable hyperlink and hides the raw URL — matches the layout
  // the Zapier version was posting in #team-meeting.
  const lines = [
    `Hey ${mention} 👋 Here are the links for our weekly meeting:`,
    "",
    ...meetings.map((m) => `→ <${m.join_url}|${m.topic}>`),
  ];

  await postBroadcast({
    channel,
    text: lines.join("\n"),
    username: "Appointment Setter",
    iconEmoji: ":calendar:",
  });

  return {
    message: `Posted ${meetings.length} Zoom links to ${channel}`,
    meetings: meetings.map((m) => ({ topic: m.topic, id: m.id })),
  };
}
