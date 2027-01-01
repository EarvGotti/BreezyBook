// Netlify function behind /ops.html, the owner's private page.
// It only reads from SimplyBook.me, and never returns or stores client names, emails or phone numbers.
// Settings live in Netlify env vars, never in this repo:
//   OPS_PASSPHRASE           at least 20 characters
//   SIMPLYBOOK_COMPANY       company login
//   SIMPLYBOOK_USER          user login
//   SIMPLYBOOK_API_USER_KEY  starts with "api_user_key_" (an account password is refused)
//   SIMPLYBOOK_SERVER        optional: simplybook.me (default), simplybook.it or simplybook.asia
const { webcrypto } = require("crypto");

const PLANS = ["starter", "standard", "premium"];
const SERVERS = ["simplybook.me", "simplybook.it", "simplybook.asia"];
const MIN_PASSPHRASE = 20;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Errors whose message is safe to show on the page.
class OpsError extends Error {
  constructor(message, statusCode = 502) { super(message); this.statusCode = statusCode; }
}

const reply = (statusCode, data) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(data),
});

async function samePassphrase(given, expected) {
  const digest = async (s) => new Uint8Array(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---- Dates. All are YYYY-MM-DD strings in the business's own time zone. ----
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

function todayIn(timeZone, now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// The last full Monday-to-Sunday week, the week before it, and the next 7 days.
function periods(today) {
  const weekStart = addDays(today, -((weekday(today) + 6) % 7) - 7);
  return {
    today, weekStart, weekEnd: addDays(weekStart, 6),
    prevStart: addDays(weekStart, -7), prevEnd: addDays(weekStart, -1),
    nextEnd: addDays(today, 6),
  };
}

// ---- Weekly report ----
// Keep only what the report needs. Client details stop here.
const slimBooking = (b) => ({
  id: b.id,
  start: String(b.start_datetime || "").replace("T", " "),
  status: b.status,
  service: (b.service && b.service.name) || "Unnamed service",
  price: Number(b.service && b.service.price) || 0,
  currency: (b.service && b.service.currency) || "",
});

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const joinNames = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

function buildReport(bookings, p) {
  const between = (from, to) => bookings.filter((b) => b.start.slice(0, 10) >= from && b.start.slice(0, 10) <= to);
  const count = (list, status) => list.filter((b) => b.status === status).length;
  const week = between(p.weekStart, p.weekEnd);
  const kept = week.filter((b) => b.status === "confirmed");
  const cancelled = count(week, "canceled");
  const previous = count(between(p.prevStart, p.prevEnd), "confirmed");
  const upcoming = count(between(p.today, p.nextEnd), "confirmed");

  const byDay = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(p.weekStart, i);
    byDay.push({ day: DAYS[weekday(date)], date, bookings: kept.filter((b) => b.start.slice(0, 10) === date).length });
  }

  const services = {};
  for (const b of kept) services[b.service] = (services[b.service] || 0) + 1;
  const topServices = Object.entries(services).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5).map(([name, n]) => ({ name, bookings: n }));

  const times = { Morning: 0, Afternoon: 0, Evening: 0 };
  for (const b of kept) {
    const hour = Number(b.start.slice(11, 13));
    times[hour < 12 ? "Morning" : hour < 17 ? "Afternoon" : "Evening"]++;
  }

  // Only add prices up when every priced booking uses the same currency.
  const priced = kept.filter((b) => b.price > 0);
  const currencies = [...new Set(priced.map((b) => b.currency))];
  const value = priced.length && currencies.length === 1 && currencies[0]
    ? { amount: Math.round(priced.reduce((sum, b) => sum + b.price, 0) * 100) / 100, currency: currencies[0] } : null;

  const summary = [], ideas = [];
  if (!kept.length) {
    summary.push("There were no confirmed bookings last week.");
  } else {
    let first = `There ${kept.length === 1 ? "was" : "were"} ${plural(kept.length, "confirmed booking")} last week`;
    if (previous) {
      const diff = kept.length - previous;
      first += diff === 0 ? ", the same as the week before" : `, ${Math.abs(diff)} ${diff > 0 ? "more" : "fewer"} than the week before`;
    }
    summary.push(`${first}.`);
    const open = byDay.filter((d) => d.bookings);
    const most = Math.max(...open.map((d) => d.bookings)), least = Math.min(...open.map((d) => d.bookings));
    const busiest = open.filter((d) => d.bookings === most).map((d) => d.day);
    const quietest = open.filter((d) => d.bookings === least).map((d) => d.day);
    if (most > least) {
      summary.push(`${joinNames(busiest)} ${busiest.length > 1 ? "were" : "was"} busiest (${most}${busiest.length > 1 ? " each" : ""}). ${joinNames(quietest)} ${quietest.length > 1 ? "were" : "was"} quietest (${least}${quietest.length > 1 ? " each" : ""}).`);
      if (kept.length >= 10) ideas.push(`${joinNames(quietest)} had the most room. A small offer for ${quietest.length > 1 ? "those days" : "that day"} could help fill it.`);
    }
    const empty = byDay.filter((d) => !d.bookings).map((d) => d.day);
    if (empty.length) summary.push(`No bookings on ${joinNames(empty)}. That's expected if the business was closed.`);
    summary.push(`Most booked: ${topServices[0].name} (${topServices[0].bookings}).`);
  }
  const total = kept.length + cancelled;
  const cancelRate = total ? Math.round((cancelled / total) * 100) : 0;
  if (cancelled) summary.push(`${plural(cancelled, "booking")} ${cancelled === 1 ? "was" : "were"} cancelled (${cancelRate}%).`);
  if (total >= 10 && cancelRate >= 15) ideas.push("Cancellations are on the high side. Check that reminders and the waitlist are switched on.");
  summary.push(`${plural(upcoming, "confirmed booking")} ${upcoming === 1 ? "is" : "are"} in the calendar for the next 7 days.`);

  return {
    weekStart: p.weekStart, weekEnd: p.weekEnd,
    confirmed: kept.length, previous, cancelled, cancelRate, upcoming,
    pending: week.filter((b) => b.status === "pending" || b.status === "process").length,
    value, byDay, times, topServices, summary, ideas,
  };
}

// ---- Setup checker ----
const clean = (s) => String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");

// SimplyBook.me doesn't document this response's format, so read it cautiously.
// Anything unclear becomes null, which the page shows as "couldn't tell".
function readFeatures(raw) {
  const inner = raw && raw.data ? raw.data : raw;
  const entries = Array.isArray(inner) ? inner.map((v) => ["", v]) : Object.entries(inner && typeof inner === "object" ? inner : {});
  return entries.filter(([, v]) => v && typeof v === "object").map(([key, v]) => {
    const flags = ["is_active", "is_turned_on", "is_enabled", "active", "enabled", "turned_on"]
      .filter((f) => v[f] !== undefined && v[f] !== null)
      .map((f) => v[f] === true || v[f] === 1 || v[f] === "1" || v[f] === "true");
    return {
      ids: [key, v.key, v.name, v.title].map(clean).filter(Boolean),
      on: flags.length && flags.every((f) => f === flags[0]) ? flags[0] : null,
    };
  });
}

function featureState(features, aliases) {
  const match = features.filter((f) => f.ids.some((id) => aliases.includes(id)));
  return match.length === 1 ? match[0].on : null;
}

const RULES = [
  { plan: "starter", label: "Own web address", aliases: ["customdomain", "customdomainname"], how: "Custom Features > Custom Domain" },
  { plan: "standard", label: "AI booking assistant", aliases: ["aivoicebooking", "aibooking", "aivoice"], how: "Custom Features > AI Voice Booking" },
  { plan: "standard", label: "Waitlist", aliases: ["waitinglist", "waitlist"], how: "Custom Features > Waiting List" },
  { plan: "standard", label: "Win back lapsed clients", aliases: ["booksoon", "booksoonnotificationsystem", "booksoonnotification"], how: "Custom Features > Book Soon Notification System" },
];
const BY_HAND = [
  { plan: "starter", label: "Branding", how: "Open the booking page and check the logo, colours and business name." },
  { plan: "starter", label: "Automatic reminders", how: "Make a test booking and check the reminder arrives." },
  { plan: "standard", label: "WhatsApp number", how: "Message the business on WhatsApp and make a test booking. Also check how it handles a general question and reaching a person." },
  { plan: "standard", label: "Assistant credits", how: "Check the AI credit balance. The assistant stops when it reaches zero." },
  { plan: "premium", label: "Review requests", how: "Complete a test booking and check the feedback request arrives." },
];

function buildChecks({ plan, features, services, tariff }) {
  const included = (item) => PLANS.indexOf(item.plan) <= PLANS.indexOf(plan);
  const checks = [];
  const live = services.filter((s) => s.is_active !== false && s.is_visible !== false).length;
  checks.push(live
    ? { label: "Services", state: "ok", note: `${plural(live, "service")} can be booked online.` }
    : { label: "Services", state: "missing", note: "No service can be booked online yet. Add one under Manage > Services." });
  if (tariff && typeof tariff.is_expired === "boolean") {
    const name = tariff.subscription_name || "Unnamed plan";
    checks.push(tariff.is_expired
      ? { label: "SimplyBook.me plan", state: "missing", note: `${name} has expired.` }
      : { label: "SimplyBook.me plan", state: "ok", note: `${name}${Number.isFinite(tariff.expire_in) ? `, ${plural(tariff.expire_in, "day")} left` : ""}.` });
  } else {
    checks.push({ label: "SimplyBook.me plan", state: "unknown", note: "Couldn't read the plan. Check it in SimplyBook.me." });
  }
  for (const rule of RULES.filter(included)) {
    const on = featureState(features, rule.aliases);
    checks.push({
      label: rule.label,
      state: on === true ? "ok" : on === false ? "missing" : "unknown",
      note: on === true ? "Switched on." : on === false ? `Switched off. Turn it on in ${rule.how}.` : `Couldn't tell. Look in ${rule.how}.`,
    });
  }
  for (const item of BY_HAND.filter(included)) checks.push({ label: item.label, state: "manual", note: item.how });
  return checks;
}

// ---- SimplyBook.me (read only) ----
async function request(url, options) {
  let res;
  try {
    res = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  } catch (e) {
    throw new OpsError("SimplyBook.me didn't respond. Try again in a minute.");
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

async function fetchAccount(env, now) {
  const base = `https://user-api-v2.${env.SIMPLYBOOK_SERVER || SERVERS[0]}`;
  const json = { "Content-Type": "application/json" };
  const login = await request(`${base}/admin/auth`, {
    method: "POST", headers: json,
    body: JSON.stringify({ company: env.SIMPLYBOOK_COMPANY, login: env.SIMPLYBOOK_USER, password: env.SIMPLYBOOK_API_USER_KEY }),
  });
  if (login.status >= 500) throw new OpsError("SimplyBook.me is having problems. Try again in a few minutes.");
  if (login.status === 429) throw new OpsError("SimplyBook.me's request limit was reached. Try again later.");
  if (!login.ok || !login.data || !login.data.token) {
    throw new OpsError("SimplyBook.me didn't accept the login. Check the company login, user login and API User Key in Netlify.");
  }
  const headers = { ...json, "X-Company-Login": env.SIMPLYBOOK_COMPANY, "X-Token": login.data.token };
  const get = async (path, optional) => {
    const res = await request(`${base}${path}`, { headers });
    if (res.ok && res.data) return res.data;
    if (optional) return null;
    if (res.status === 429) throw new OpsError("SimplyBook.me's request limit was reached. Try again later.");
    if (res.status === 403) throw new OpsError("This SimplyBook.me user isn't allowed to read bookings. Use an admin user.");
    throw new OpsError(`SimplyBook.me returned an error (${res.status}).`);
  };
  let complete = true;
  const getAll = async (path, filters = {}) => {
    const items = [];
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ ...filters, page: String(page), on_page: String(PAGE_SIZE) });
      const data = await get(`${path}?${query}`);
      if (!Array.isArray(data.data)) throw new OpsError("SimplyBook.me sent a reply this page doesn't understand.");
      items.push(...data.data);
      if (page >= ((data.metadata && data.metadata.pages_count) || 1)) return items;
      if (page >= MAX_PAGES) { complete = false; return items; }
    }
  };

  try {
    // One request at a time: SimplyBook.me allows at most 2 in parallel.
    const company = await get("/admin/company/info");
    let timeZone = company.timezone, today;
    try { if (!timeZone) throw new Error("missing"); today = todayIn(timeZone, now); } catch (e) { timeZone = "UTC"; today = todayIn("UTC", now); }
    const p = periods(today);
    const range = { "filter[date_from]": p.prevStart, "filter[date_to]": p.nextEnd };
    // Ask for cancelled bookings separately, in case the normal list leaves them out.
    const listed = await getAll("/admin/bookings", range);
    const cancelled = await getAll("/admin/bookings", { ...range, "filter[status]": "canceled" });
    const unique = new Map();
    for (const b of [...listed, ...cancelled]) unique.set(b.id, slimBooking(b));
    const services = await getAll("/admin/services");
    const features = readFeatures(await get("/admin/plugins", true));
    const tariff = await get("/admin/tariff/current", true);
    return { name: company.name || env.SIMPLYBOOK_COMPANY, timeZone, p, bookings: [...unique.values()], services, features, tariff, complete };
  } finally {
    // Sign out. A failure here doesn't affect the report.
    await request(`${base}/admin/auth/logout`, { method: "POST", headers, body: JSON.stringify({ auth_token: login.data.token }) }).catch(() => {});
  }
}

// ---- Made-up salon, so the page can be tried without an account ----
function sampleAccount(now) {
  const timeZone = "America/Nassau";
  const p = periods(todayIn(timeZone, now));
  const menu = [["Braids", 120], ["Haircut", 35], ["Silk press", 65], ["Manicure", 30]];
  const perDay = [0, 2, 3, 5, 6, 8, 7]; // Sunday to Saturday
  const bookings = [];
  for (let date = p.prevStart; date <= p.nextEnd; date = addDays(date, 1)) {
    const n = Math.max(0, perDay[weekday(date)] - (date < p.weekStart ? 1 : 0) - (date >= p.today ? 2 : 0));
    for (let i = 0; i < n; i++) {
      const [service, price] = menu[(i + weekday(date)) % menu.length];
      bookings.push({
        id: bookings.length + 1, start: `${date} ${String(9 + i).padStart(2, "0")}:00:00`,
        status: i === 4 ? "canceled" : "confirmed", service, price, currency: "USD",
      });
    }
  }
  return {
    name: "Sample Salon (made up)", timeZone, p, bookings, complete: true,
    services: menu.map(([name]) => ({ name, is_active: true, is_visible: true })),
    features: readFeatures([
      { name: "Custom Domain", is_active: true }, { name: "AI Voice Booking", is_active: true },
      { name: "Waiting List", is_active: false }, { name: "Book Soon Notification System", is_active: false },
    ]),
    tariff: { subscription_name: "Sample plan", is_expired: false, expire_in: 21 },
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return reply(405, { error: "Method not allowed" });
  let body;
  try { body = JSON.parse(event.body || "{}") || {}; } catch (e) { return reply(400, { error: "Bad request" }); }
  if (!PLANS.includes(body.plan)) return reply(400, { error: "Choose a plan." });

  try {
    let account;
    if (body.sample === true) {
      account = sampleAccount(new Date());
    } else {
      const env = process.env;
      const expected = env.OPS_PASSPHRASE || "";
      if (expected.length < MIN_PASSPHRASE) return reply(503, { error: `Not set up yet. Add OPS_PASSPHRASE (at least ${MIN_PASSPHRASE} characters) in Netlify, then redeploy.` });
      if (!(await samePassphrase(String(body.passphrase || ""), expected))) {
        await new Promise((r) => setTimeout(r, 1000)); // Slow down guessing.
        return reply(401, { error: "That passphrase isn't right." });
      }
      const missing = ["SIMPLYBOOK_COMPANY", "SIMPLYBOOK_USER", "SIMPLYBOOK_API_USER_KEY"].filter((name) => !env[name]);
      if (missing.length) return reply(503, { error: `Still missing in Netlify: ${missing.join(", ")}.` });
      if (!env.SIMPLYBOOK_API_USER_KEY.startsWith("api_user_key_")) return reply(503, { error: "SIMPLYBOOK_API_USER_KEY should be an API User Key, which starts with api_user_key_. Don't use your account password." });
      if (env.SIMPLYBOOK_SERVER && !SERVERS.includes(env.SIMPLYBOOK_SERVER)) return reply(503, { error: `SIMPLYBOOK_SERVER must be one of: ${SERVERS.join(", ")}.` });
      account = await fetchAccount(env, new Date());
    }
    return reply(200, {
      sample: body.sample === true, business: account.name, plan: body.plan, timeZone: account.timeZone, complete: account.complete,
      checks: buildChecks({ plan: body.plan, features: account.features, services: account.services, tariff: account.tariff }),
      report: buildReport(account.bookings, account.p),
    });
  } catch (e) {
    console.error("Ops report failed:", e.message);
    return e instanceof OpsError ? reply(e.statusCode, { error: e.message }) : reply(500, { error: "Something went wrong. Try again." });
  }
};
