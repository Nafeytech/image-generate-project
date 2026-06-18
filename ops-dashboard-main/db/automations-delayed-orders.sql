-- ops-dashboard: seed the "Delayed Orders Alert" automation.
--
-- One-off insert into public.automations so the cron runner picks it
-- up on next boot. The `handler` value ('delayed-orders') maps to
-- src/modules/automations/handlers/delayed-orders.js via
-- src/modules/automations/registry.js.
--
-- Re-running is safe: `on conflict (handler) do nothing` keeps the
-- existing row (channel + tag_users config + status) intact.
--
-- Schedule notes:
--   - '0 7 * * *' fires at 07:00 daily.
--   - The cron runner anchors every job in Europe/Amsterdam (see
--     src/modules/automations/cron-runner.js), so this is 07:00 local
--     regardless of where the host machine thinks it is.
--
-- After running:
--   1. Restart the server (cron runner picks up the new row on init).
--   2. Open the Automations tab → pick a Slack channel + tag users.
--   3. Manually trigger via the "Run now" button to verify the message.
--
-- Run ONCE in the Supabase SQL editor:
--   https://supabase.com/dashboard/project/<ref>/sql

insert into public.automations (name, description, handler, schedule, status)
values (
  'Delayed Orders Alert',
  'Posts a daily Slack digest of orders past their per-status delay threshold (pending > 5d, info-received > 5d, in-transit > 10d). Only counts stores with a Parcel Panel API key. Skipped silently when nothing is delayed.',
  'delayed-orders',
  '0 7 * * *',
  'active'
)
on conflict (handler) do nothing;
