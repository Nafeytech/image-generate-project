// Map Finance + Supply Chain + Home dashboard period buckets to JS
// Date ranges, and resolve the comparison range that pairs with each
// period (used by Home for its "vs last period" deltas).
//
// Three families of periods live here:
//   - Single-day shortcuts:  today, yesterday
//   - Calendar shortcuts:    this_week, this_month, this_year (Home)
//   - Rolling windows:       7d, 14d, 30d, 60d (Finance, Supply Chain)
// Plus 'custom' for an operator-supplied YYYY-MM-DD range.
//
// Calendar shortcuts always start at the local-timezone anchor of the
// current week / month / year and end at the current moment, so they
// reflect "from the start of this week/month/year up to NOW". The
// elapsed slice is what the Home dashboard compares against the same-
// elapsed slice of the previous week / month / year — partial-vs-full
// comparisons distort percentage deltas, especially early in a month.
//
// Day boundaries use the server's local timezone (the operator's
// machine). "Last 7 days" matches what the operator would say out
// loud, not what UTC midnight implies.
//
// 60 days is the upper bound for the rolling windows because that
// matches Shopify's read_orders rolling window. The calendar
// shortcuts can extend further back (this_year, etc.) but the data
// only exists in the local SQLite cache up to SYNC_HISTORY_DAYS — the
// Home aggregator quietly returns whatever is there.

const ROLLING_WINDOWS = {
  '7d':  { days: 7,  label: 'Last 7 days' },
  '14d': { days: 14, label: 'Last 14 days' },
  '30d': { days: 30, label: 'Last 30 days' },
  '60d': { days: 60, label: 'Last 60 days' },
};

const CALENDAR_SHORTCUTS = new Set(['this_week', 'this_month', 'this_year']);

const PERIODS = new Set([
  'today',
  'yesterday',
  ...CALENDAR_SHORTCUTS,
  ...Object.keys(ROLLING_WINDOWS),
  'custom',
]);

export function resolvePeriod({ period, from, to }) {
  if (!PERIODS.has(period)) {
    throw new Error(
      `Unknown period '${period}'. Use one of: ${[...PERIODS].join(', ')}.`,
    );
  }

  const now = new Date();
  let start;
  let end;

  if (period === 'today') {
    start = startOfDay(now);
    end = now;
  } else if (period === 'yesterday') {
    const y = daysAgo(now, 1);
    start = startOfDay(y);
    end = endOfDay(y);
  } else if (period === 'this_week') {
    start = startOfWeek(now);
    end = now;
  } else if (period === 'this_month') {
    start = startOfMonth(now);
    end = now;
  } else if (period === 'this_year') {
    start = startOfYear(now);
    end = now;
  } else if (period === 'custom') {
    if (!from || !to) {
      throw new Error("period 'custom' requires both 'from' and 'to' query params (YYYY-MM-DD).");
    }
    const f = parseDate(from);
    const t = parseDate(to);
    if (!f || !t) {
      throw new Error("'from'/'to' must be ISO date strings like 2026-05-01.");
    }
    if (f > t) {
      throw new Error("'from' must be on or before 'to'.");
    }
    start = startOfDay(f);
    end = endOfDay(t);
  } else {
    const { days } = ROLLING_WINDOWS[period];
    start = startOfDay(daysAgo(now, days));
    end = now;
  }

  return {
    period,
    from: start,
    to: end,
    fromIso: start.toISOString(),
    toIso: end.toISOString(),
    label: humanLabel({ period, from: start, to: end }),
  };
}

// Resolve the comparison range that pairs with a given period. Used by
// the Home dashboard to render "↑ 8% vs last month"-style deltas.
//
// For partial periods (this_week / this_month / this_year while we're
// mid-period) the comparison covers the SAME ELAPSED slice of the
// previous period — comparing partial-vs-full would make the Home
// cards always look bad on the 1st of the month and always look great
// on the last day. The same-elapsed approach also works coherently for
// today (current-day-elapsed-hours vs yesterday's same-hours).
//
// 'today' is the one exception by operator preference: its comparison
// is the FULL previous day. That gives "did today already beat
// yesterday?" rather than "are we ahead of yesterday at this hour?"
// which is a more natural read for an at-a-glance dashboard.
//
// Returns the same shape as resolvePeriod, plus a `kind` field
// describing the comparison ("yesterday", "previous month", etc.).
export function resolveComparisonRange({ period, range }) {
  const now = new Date();

  if (period === 'today') {
    // Full yesterday — see comment above.
    const y = startOfDay(daysAgo(now, 1));
    return makeRange(y, endOfDay(y), 'yesterday', 'Yesterday');
  }
  if (period === 'yesterday') {
    const d = startOfDay(daysAgo(now, 2));
    return makeRange(d, endOfDay(d), 'day_before_yesterday', '2 days ago');
  }

  const elapsedMs = range.to.getTime() - range.from.getTime();

  if (period === 'this_week') {
    const lwStart = subDays(startOfWeek(now), 7);
    const lwEnd = clampToEndOfWeek(new Date(lwStart.getTime() + elapsedMs), lwStart);
    return makeRange(lwStart, lwEnd, 'last_week', 'Last week');
  }
  if (period === 'this_month') {
    const lmStart = subMonths(startOfMonth(now), 1);
    const lmEndOfMonth = endOfMonth(lmStart);
    let lmEnd = new Date(lmStart.getTime() + elapsedMs);
    if (lmEnd > lmEndOfMonth) lmEnd = lmEndOfMonth;
    return makeRange(lmStart, lmEnd, 'last_month', 'Last month');
  }
  if (period === 'this_year') {
    const lyStart = startOfYear(subYears(now, 1));
    const lyEndOfYear = endOfYear(lyStart);
    let lyEnd = new Date(lyStart.getTime() + elapsedMs);
    if (lyEnd > lyEndOfYear) lyEnd = lyEndOfYear;
    return makeRange(lyStart, lyEnd, 'last_year', 'Last year');
  }
  if (period === 'custom') {
    const len = elapsedMs;
    const cStart = new Date(range.from.getTime() - len);
    const cEnd = new Date(range.from.getTime() - 1);
    return makeRange(cStart, cEnd, 'previous_range', 'Previous range');
  }
  // Rolling 7d / 14d / 30d / 60d → previous N-day window.
  const w = ROLLING_WINDOWS[period];
  if (w) {
    const prevTo = new Date(range.from.getTime() - 1);
    const prevFrom = new Date(prevTo.getTime() - w.days * 24 * 3600 * 1000);
    return makeRange(prevFrom, prevTo, `previous_${period}`, `Previous ${w.days} days`);
  }
  return null;
}

function makeRange(start, end, period, label) {
  return {
    period,
    from: start,
    to: end,
    fromIso: start.toISOString(),
    toIso: end.toISOString(),
    label,
  };
}

function daysAgo(d, n) {
  const out = new Date(d);
  out.setDate(out.getDate() - n);
  return out;
}

function subDays(d, n) { return daysAgo(d, n); }

function subMonths(d, n) {
  const out = new Date(d);
  out.setMonth(out.getMonth() - n);
  return out;
}

function subYears(d, n) {
  const out = new Date(d);
  out.setFullYear(out.getFullYear() - n);
  return out;
}

function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

// ISO week — starts Monday. Locale-agnostic enough for NL/EU operators.
function startOfWeek(d) {
  const out = startOfDay(d);
  const dow = out.getDay(); // 0=Sun … 6=Sat
  const offset = (dow + 6) % 7; // Mon=0, Tue=1, …, Sun=6
  out.setDate(out.getDate() - offset);
  return out;
}

function clampToEndOfWeek(end, weekStart) {
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  const limit = endOfDay(weekEnd);
  return end > limit ? limit : end;
}

function startOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
}

function endOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
}

function startOfYear(d) {
  return new Date(d.getFullYear(), 0, 1, 0, 0, 0, 0);
}

function endOfYear(d) {
  return new Date(d.getFullYear(), 11, 31, 23, 59, 59, 999);
}

function parseDate(s) {
  if (!s) return null;
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    // Fall back to a more permissive parse for the ISO timestamp form.
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
  return Number.isFinite(d.getTime()) ? d : null;
}

function humanLabel({ period, from, to }) {
  if (period === 'today') return 'Today';
  if (period === 'yesterday') return 'Yesterday';
  if (period === 'this_week') return 'This week';
  if (period === 'this_month') return 'This month';
  if (period === 'this_year') return 'This year';
  const window = ROLLING_WINDOWS[period];
  if (window) return window.label;
  return `${fmt(from)} → ${fmt(to)}`;
}

function fmt(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
