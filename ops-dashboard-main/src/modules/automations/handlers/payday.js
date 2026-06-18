// Handler: Payday
//
// Runs on the 1st and 16th of each month. The body varies slightly
// between the two dates because each payday covers a different
// period (1st covers the 16th–end of previous month; 16th covers
// 1st–15th of current month). Posts as "Payroll Assistant" to the
// channel configured via the Automations UI dropdown.

import { postBroadcast, mentionString } from "../slack-broadcast.js";
import { buildPayrollHours } from "../../hubstaff/team-aggregator.js";

export const configSchema = [
  {
    key: "channel",
    label: "Slack channel",
    type: "slack_channel",
    required: true,
    description: "Where to post the payday reminder.",
  },
  {
    key: "tag_users",
    label: "Tag people",
    type: "slack_user_multi",
    required: false,
    description: "Workspace members to @-mention. Falls back to @everyone if empty.",
  },
];

function isoDate(year, monthIdx, day) {
  return `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Returns both a human label and the (fromDate, toDate) bounds the
// payroll-hours query needs. Off-cycle manual runs return null for
// the dates so the handler can degrade to the old "no hours" output.
function periodFor(now = new Date()) {
  const day = now.getUTCDate();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  if (day === 1) {
    // 1st of the month → covers 16th through end of the PREVIOUS month.
    const prevMonth = month === 0 ? 11 : month - 1;
    const prevYear = month === 0 ? year - 1 : year;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthName = new Date(Date.UTC(prevYear, prevMonth, 1))
      .toLocaleString("en-US", { month: "long", timeZone: "UTC" });
    return {
      label: `${monthName} 16 – ${monthName} ${lastDay}`,
      fromDate: isoDate(prevYear, prevMonth, 16),
      toDate: isoDate(prevYear, prevMonth, lastDay),
    };
  }
  if (day === 16) {
    // 16th → covers 1st through 15th of the CURRENT month.
    const monthName = now.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
    return {
      label: `${monthName} 1 – ${monthName} 15`,
      fromDate: isoDate(year, month, 1),
      toDate: isoDate(year, month, 15),
    };
  }
  return { label: "(manual run, off-cycle)", fromDate: null, toDate: null };
}

// Pull tracked hours per member from Hubstaff (via Supabase) for the
// pay period. Returns the Slack-formatted block, or an empty string if
// there's no data / the period is off-cycle / the call errors.
async function buildHoursBlock({ fromDate, toDate }) {
  if (!fromDate || !toDate) return "";
  try {
    const rows = await buildPayrollHours({ fromDate, toDate });
    if (rows.length === 0) return "";
    const total = rows.reduce((acc, r) => acc + r.hours, 0);
    const formatted = rows
      .map((r) => `${r.name}: ${r.hours.toFixed(1)}h`)
      .join(" · ");
    return [
      "",
      `*Tracked hours this period* (Hubstaff, total ${total.toFixed(1)}h):`,
      formatted,
    ].join("\n");
  } catch (err) {
    console.warn(`[payday] hours block skipped: ${err.message}`);
    return "";
  }
}

export async function run({ automation, now = new Date() } = {}) {
  const channel = automation?.config?.channel;
  if (!channel) {
    throw new Error("No Slack channel configured — pick one in the Automations tab.");
  }

  const { label, fromDate, toDate } = periodFor(now);
  const hoursBlock = await buildHoursBlock({ fromDate, toDate });
  const mention = mentionString(automation?.config?.tag_users);
  const blocks = [
    `Hey ${mention}, it's payday! 💰`,
    `This payday covers the *${label}* period.`,
    [
      "Please make sure to:",
      "• Check your logged hours for the period and confirm they're accurate",
      "• Fill in the invoice template with your hours, rate, and totals",
      "• Submit your invoice today so payments can go out without delay",
    ].join("\n"),
  ];
  if (hoursBlock) blocks.push(hoursBlock.replace(/^\n/, ""));
  blocks.push("If anything looks off in your hours, flag it in this channel before submitting. Thanks! 🙏");

  await postBroadcast({
    channel,
    text: blocks.join("\n\n"),
    username: "Payroll Assistant",
    iconEmoji: ":moneybag:",
  });

  return { message: `Posted payday reminder to ${channel} for period ${label}`, period: label };
}
