// Zoom Server-to-Server OAuth client. Used by the Weekly Meeting
// automation to provision the three meeting rooms before posting their
// join links to Slack.
//
// Auth flow:
//   POST https://zoom.us/oauth/token?grant_type=account_credentials&account_id=<id>
//   with Basic auth of <CLIENT_ID:CLIENT_SECRET>
//   -> { access_token, expires_in, ... }
//
// Token TTL is ~1 hour; we cache + auto-refresh.

let cachedToken = null; // { token: string, expiresAt: number (ms epoch) }

async function fetchAccessToken() {
  const { ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET } = process.env;
  if (!ZOOM_ACCOUNT_ID || !ZOOM_CLIENT_ID || !ZOOM_CLIENT_SECRET) {
    throw new Error(
      "Zoom is not configured — set ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET in .env",
    );
  }
  const basic = Buffer.from(`${ZOOM_CLIENT_ID}:${ZOOM_CLIENT_SECRET}`).toString("base64");
  const url = `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(
    ZOOM_ACCOUNT_ID,
  )}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    throw new Error(`Zoom token request failed: ${data?.reason || data?.error || `HTTP ${res.status}`}`);
  }
  cachedToken = {
    token: data.access_token,
    // Refresh 60s before actual expiry to dodge clock skew.
    expiresAt: Date.now() + Math.max(0, (data.expires_in - 60) * 1000),
  };
  return cachedToken.token;
}

async function getToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }
  return fetchAccessToken();
}

// Create one Zoom meeting via /users/{userId}/meetings.
// topic     — title of the meeting (e.g. "Customer Service")
// startISO  — when the meeting begins (ISO 8601). Defaults to "now",
//             which produces a meeting that's joinable immediately and
//             remains valid for the day.
// duration  — minutes (default 60)
// hostUser  — user-id or email; defaults to ZOOM_HOST_EMAIL or "me"
//             (the OAuth app's authorising user)
export async function createMeeting({ topic, startISO, duration = 60, hostUser } = {}) {
  if (!topic) throw new Error("createMeeting: topic is required");
  const user = hostUser || process.env.ZOOM_HOST_EMAIL || "me";
  const token = await getToken();

  const body = {
    topic,
    type: 2, // scheduled meeting
    start_time: startISO || new Date().toISOString(),
    duration,
    timezone: "Europe/Amsterdam",
    settings: {
      join_before_host: true,
      waiting_room: false,
      mute_upon_entry: false,
      approval_type: 2, // no registration required
    },
  };

  const res = await fetch(
    `https://api.zoom.us/v2/users/${encodeURIComponent(user)}/meetings`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.join_url) {
    throw new Error(
      `Zoom createMeeting "${topic}" failed: ${data?.message || `HTTP ${res.status}`}`,
    );
  }
  return {
    topic,
    join_url: data.join_url,
    start_url: data.start_url,
    id: data.id,
    password: data.password,
  };
}

// Convenience: create N meetings in parallel. Returns array in the
// same order as the topics input.
export async function createMeetings(topics, opts = {}) {
  return Promise.all(topics.map((t) => createMeeting({ ...opts, topic: t })));
}
