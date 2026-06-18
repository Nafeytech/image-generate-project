// Team aggregator — derives the shapes the Home widget + Team tab
// expect from the hubstaff_users / hubstaff_activities tables.
//
// All reads are date-bucket-aware in Europe/Amsterdam local time —
// matches how the operator thinks about "today" and "this week"
// (Monday→Sunday). Hubstaff's `date` column is stored as a calendar
// day so the local-time interpretation just falls out of using
// today's YYYY-MM-DD on the server.

import { requireAdminClient } from '../../lib/supabase.js';

function isoLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function startOfWeek(d) {
  // Monday-anchored week. Mirrors finance-periods.js so Team and
  // Finance/Home all agree on what "this week" means.
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  const dow = out.getDay(); // 0=Sun … 6=Sat
  const offset = (dow + 6) % 7; // Mon=0
  out.setDate(out.getDate() - offset);
  return out;
}
function addDays(d, n) {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

// Returns an array of YYYY-MM-DD strings, Monday → Sunday, for the
// week containing `anchor` (defaults to today).
function weekDays(anchor = new Date()) {
  const start = startOfWeek(anchor);
  return Array.from({ length: 7 }, (_, i) => isoLocalDate(addDays(start, i)));
}

function secondsToHours(s) {
  return Math.round(((Number(s) || 0) / 3600) * 10) / 10;
}

// Pull every activity row in a date window and group by user. Single
// query — for our team sizes (<20 people × 14 days × maybe 3 projects)
// the result set is tiny.
async function readActivities({ fromDate, toDate }) {
  const supabase = requireAdminClient();
  const { data, error } = await supabase
    .from('hubstaff_activities')
    .select('hubstaff_user_id, user_name, date, tracked_seconds, project_name')
    .gte('date', fromDate)
    .lte('date', toDate);
  if (error) throw new Error(`hubstaff_activities read: ${error.message}`);
  return data || [];
}

async function readUsers() {
  const supabase = requireAdminClient();
  // Retry without pay_rate / pay_currency if migration 009 hasn't
  // been applied yet — same graceful-degradation pattern as the
  // other readers. Labor cost just renders as "—" until the cols
  // exist.
  let { data, error } = await supabase
    .from('hubstaff_users')
    .select('id, name, email, status, last_seen, pay_rate, pay_currency')
    .order('name', { ascending: true });
  if (error && /(pay_rate|pay_currency)/i.test(error.message || '')) {
    const retry = await supabase
      .from('hubstaff_users')
      .select('id, name, email, status, last_seen')
      .order('name', { ascending: true });
    data = retry.data;
    error = retry.error;
  }
  if (error) throw new Error(`hubstaff_users read: ${error.message}`);
  return data || [];
}

// Centralised date-range resolver for the Team tab presets. Returns
// { fromDate, toDate, label } in local-timezone YYYY-MM-DD. Mirrors
// the finance-periods.js pattern but with payroll-friendly windows.
//
// Supported preset keys:
//   today, yesterday, this_week, last_week, this_month,
//   first_half (1st–15th), second_half (16th–end-of-month), custom
//
// For 'custom', the caller must pass explicit fromDate + toDate.
export function resolveTeamPeriod({ period, fromDate, toDate } = {}) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  const pad = (n) => String(n).padStart(2, '0');
  const make = (year, month, day) => `${year}-${pad(month + 1)}-${pad(day)}`;
  const lastDayOfMonth = (year, month) => new Date(year, month + 1, 0).getDate();

  switch (period) {
    case 'today': {
      const t = make(y, m, d);
      return { period, fromDate: t, toDate: t, label: 'Today' };
    }
    case 'yesterday': {
      const dt = new Date(y, m, d - 1);
      const t = make(dt.getFullYear(), dt.getMonth(), dt.getDate());
      return { period, fromDate: t, toDate: t, label: 'Yesterday' };
    }
    case 'this_week': {
      const start = new Date(y, m, d);
      const dow = start.getDay(); // 0=Sun … 6=Sat
      const offset = (dow + 6) % 7;
      start.setDate(start.getDate() - offset);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      return {
        period,
        fromDate: make(start.getFullYear(), start.getMonth(), start.getDate()),
        toDate: make(end.getFullYear(), end.getMonth(), end.getDate()),
        label: 'This week',
      };
    }
    case 'last_week': {
      const start = new Date(y, m, d);
      const dow = start.getDay();
      const offset = (dow + 6) % 7;
      start.setDate(start.getDate() - offset - 7);
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      return {
        period,
        fromDate: make(start.getFullYear(), start.getMonth(), start.getDate()),
        toDate: make(end.getFullYear(), end.getMonth(), end.getDate()),
        label: 'Last week',
      };
    }
    case 'this_month': {
      return {
        period,
        fromDate: make(y, m, 1),
        toDate: make(y, m, lastDayOfMonth(y, m)),
        label: 'This month',
      };
    }
    case 'first_half': {
      // 1st through 15th of the CURRENT month — common pay period.
      return {
        period,
        fromDate: make(y, m, 1),
        toDate: make(y, m, 15),
        label: '1st – 15th',
      };
    }
    case 'second_half': {
      // 16th through end of the CURRENT month.
      return {
        period,
        fromDate: make(y, m, 16),
        toDate: make(y, m, lastDayOfMonth(y, m)),
        label: '16th – end',
      };
    }
    case 'custom': {
      if (!fromDate || !toDate) {
        throw new Error("period 'custom' requires fromDate + toDate (YYYY-MM-DD)");
      }
      return { period, fromDate, toDate, label: `${fromDate} → ${toDate}` };
    }
    default:
      throw new Error(`Unknown team period '${period}'`);
  }
}

// Home widget payload — today's totals + a tiny per-user list ordered
// by hours desc so the active people show up first.
export async function buildTeamTodayOverview() {
  const today = isoLocalDate(new Date());
  const [users, activities] = await Promise.all([
    readUsers(),
    readActivities({ fromDate: today, toDate: today }),
  ]);
  const byUser = new Map();
  for (const a of activities) {
    const prev = byUser.get(a.hubstaff_user_id) || 0;
    byUser.set(a.hubstaff_user_id, prev + (Number(a.tracked_seconds) || 0));
  }
  // Mini-list shape: { id, name, hoursToday, activeToday }
  const members = users
    .filter((u) => u.status === 'active')
    .map((u) => {
      const sec = byUser.get(u.id) || 0;
      return {
        id: u.id,
        name: u.name,
        hoursToday: secondsToHours(sec),
        activeToday: sec > 0,
      };
    })
    .sort((a, b) => b.hoursToday - a.hoursToday || a.name.localeCompare(b.name));

  const totalHoursToday = members.reduce((acc, m) => acc + m.hoursToday, 0);
  const onlineCount = members.filter((m) => m.activeToday).length;
  return {
    today,
    totalHoursToday: Math.round(totalHoursToday * 10) / 10,
    onlineCount,
    activeTotal: members.length,
    members,
  };
}

// Team tab payload — per-user totals across today / this week /
// last week, plus a 7-day bar series for the team chart.
export async function buildTeamWeekOverview() {
  const today = new Date();
  const todayKey = isoLocalDate(today);
  const thisWeekDays = weekDays(today);
  const lastWeekDays = weekDays(addDays(startOfWeek(today), -1));
  const earliestDate = lastWeekDays[0];
  const latestDate = thisWeekDays[thisWeekDays.length - 1];

  const [users, activities] = await Promise.all([
    readUsers(),
    readActivities({ fromDate: earliestDate, toDate: latestDate }),
  ]);

  const thisWeekSet = new Set(thisWeekDays);
  const lastWeekSet = new Set(lastWeekDays);

  // Per-user accumulators.
  const acc = new Map();
  for (const u of users) {
    acc.set(u.id, {
      id: u.id,
      name: u.name,
      status: u.status,
      hoursToday: 0,
      hoursThisWeek: 0,
      hoursLastWeek: 0,
    });
  }
  // Per-day team totals (this week only — that's what the bar chart needs).
  const teamPerDay = new Map(thisWeekDays.map((d) => [d, 0]));

  for (const a of activities) {
    const slot = acc.get(a.hubstaff_user_id);
    if (!slot) continue;
    const sec = Number(a.tracked_seconds) || 0;
    if (a.date === todayKey) slot.hoursToday += sec;
    if (thisWeekSet.has(a.date)) {
      slot.hoursThisWeek += sec;
      teamPerDay.set(a.date, (teamPerDay.get(a.date) || 0) + sec);
    } else if (lastWeekSet.has(a.date)) {
      slot.hoursLastWeek += sec;
    }
  }

  const members = [...acc.values()]
    .map((m) => ({
      ...m,
      hoursToday: secondsToHours(m.hoursToday),
      hoursThisWeek: secondsToHours(m.hoursThisWeek),
      hoursLastWeek: secondsToHours(m.hoursLastWeek),
    }))
    .sort((a, b) => b.hoursThisWeek - a.hoursThisWeek || a.name.localeCompare(b.name));

  const teamWeekSeries = thisWeekDays.map((d) => ({
    date: d,
    hours: secondsToHours(teamPerDay.get(d) || 0),
  }));
  const teamWeekTotal = teamWeekSeries.reduce((acc, p) => acc + p.hours, 0);

  return {
    today: todayKey,
    weekStart: thisWeekDays[0],
    weekEnd: thisWeekDays[6],
    teamWeekTotal: Math.round(teamWeekTotal * 10) / 10,
    teamWeekSeries,
    members,
  };
}

// Used by the Payday handler — totals tracked seconds per user in
// the given (from, to) date window (inclusive), returned as
// [{ userId, name, hours }] sorted by hours desc. Window is
// arbitrary so the handler can pass last-pay-period dates.
export async function buildPayrollHours({ fromDate, toDate }) {
  const [users, activities] = await Promise.all([
    readUsers(),
    readActivities({ fromDate, toDate }),
  ]);
  const acc = new Map(users.map((u) => [u.id, { userId: u.id, name: u.name, status: u.status, seconds: 0 }]));
  for (const a of activities) {
    const slot = acc.get(a.hubstaff_user_id);
    if (!slot) continue;
    slot.seconds += Number(a.tracked_seconds) || 0;
  }
  return [...acc.values()]
    .filter((m) => m.status === 'active' || m.seconds > 0)
    .map((m) => ({ userId: m.userId, name: m.name, hours: secondsToHours(m.seconds) }))
    .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
}

// Full payroll for a date window — hours × pay_rate per member,
// plus totals. Used by the Team tab's payroll card and the labor
// cost KPI on Finance. Currency is per-member (pay_currency); the
// caller decides how to aggregate mixed currencies.
//
// Members without a pay_rate (typically owners) appear in the list
// with rate=null + cost=null so the UI can render "—". They don't
// contribute to the total.
export async function buildPayrollBreakdown({ fromDate, toDate }) {
  const [users, activities] = await Promise.all([
    readUsers(),
    readActivities({ fromDate, toDate }),
  ]);
  const acc = new Map(users.map((u) => [u.id, {
    userId: u.id,
    name: u.name,
    status: u.status,
    payRate: u.pay_rate == null ? null : Number(u.pay_rate),
    payCurrency: u.pay_currency || null,
    seconds: 0,
  }]));
  for (const a of activities) {
    const slot = acc.get(a.hubstaff_user_id);
    if (!slot) continue;
    slot.seconds += Number(a.tracked_seconds) || 0;
  }

  const members = [...acc.values()]
    // Hide members with neither tracked time nor a rate — keeps the
    // payroll card free of dormant owner rows.
    .filter((m) => m.seconds > 0 || m.payRate != null)
    .map((m) => {
      const hours = secondsToHours(m.seconds);
      const cost = m.payRate != null && Number.isFinite(m.payRate)
        ? Math.round(hours * m.payRate * 100) / 100
        : null;
      return {
        userId: m.userId,
        name: m.name,
        status: m.status,
        hours,
        payRate: m.payRate,
        payCurrency: m.payCurrency,
        cost,
      };
    })
    .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));

  // Totals per currency — owners + members without rates don't
  // contribute. Returned as a Map-shaped object the UI can render.
  const totalsByCurrency = {};
  let totalHours = 0;
  for (const m of members) {
    totalHours += m.hours;
    if (m.cost == null || !m.payCurrency) continue;
    totalsByCurrency[m.payCurrency] = round2(
      (totalsByCurrency[m.payCurrency] || 0) + m.cost,
    );
  }
  return {
    fromDate,
    toDate,
    members,
    totalHours: Math.round(totalHours * 10) / 10,
    totalsByCurrency,
  };
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}
