// TalentSouq production monitor: the second look, from outside Supabase.
// The first look is the ops-alert function in the karehan repo, which the
// database runs every 10 minutes. This one runs whenever GitHub starts it
// (often late), and notices when ops-alert or Supabase itself has stopped.
// No dependencies: Node 20+ only.
//
// This repo is PUBLIC (so Actions minutes are free), which means its logs are
// public too. Logs print check names and pass/fail only. Details go to the
// alert email and the ntfy push, never to the log.
//
//   node monitor.mjs check        run every check, alert on changes
//   node monitor.mjs daily        send the daily summary email
//   node monitor.mjs test-alert   send a test alert to every channel
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import tls from "node:tls";

const env = process.env;
const STATE_FILE = new URL("./state.json", import.meta.url);
const FAILS_BEFORE_ALERT = 2; // two runs in a row, so one blip never pages anyone
const RECHECK_MS = 120_000; // GitHub's runs can be hours apart, so a failure is checked again in the same run
const SSL_WARN_DAYS = 14;
const TIMEOUT_MS = 20_000;

const SUPABASE_URL = env.SUPABASE_URL || "https://mosozzwqubqrbarrpijn.supabase.co";
const PAGES = {
  "Website home": "https://talentsouq.it.com/",
  "Website privacy page": "https://talentsouq.it.com/privacy",
  "Website terms page": "https://talentsouq.it.com/terms",
  "Admin sign-in page": "https://admin.talentsouq.it.com/login",
};
const SSL_HOSTS = ["talentsouq.it.com", "admin.talentsouq.it.com", new URL(SUPABASE_URL).host];

// ---------- helpers ----------

async function http(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { redirect: "follow", ...opts, signal: ctrl.signal });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers };
  } catch (e) {
    return { status: 0, headers: new Headers(), text: e.name === "AbortError" ? "timed out" : String(e.message ?? e) };
  } finally {
    clearTimeout(timer);
  }
}

/** One retry after 5 s for network errors and 5xx, to ride out blips. */
async function httpRetry(url, opts) {
  const first = await http(url, opts);
  if (first.status !== 0 && first.status < 500) return first;
  await new Promise((r) => setTimeout(r, 5000));
  return http(url, opts);
}

const pass = (name) => ({ name, ok: true, detail: "" });
const fail = (name, detail) => ({ name, ok: false, detail });
const describe = (r) => (r.status === 0 ? r.text : `HTTP ${r.status}`);

function certDaysLeft(host) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: TIMEOUT_MS }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      resolve(cert?.valid_to ? (Date.parse(cert.valid_to) - Date.now()) / 864e5 : null);
    });
    socket.on("error", () => resolve(null));
    socket.on("timeout", () => { socket.destroy(); resolve(null); });
  });
}

// ---------- checks ----------

async function checkPages() {
  return Promise.all(Object.entries(PAGES).map(async ([name, url]) => {
    const r = await httpRetry(url);
    if (r.status === 200) return pass(name);
    // Before launch the website asks for a password on most pages. That prompt
    // means the site is up; any other 401 does not.
    const prelaunch = r.status === 401 && /pre-launch/i.test(r.headers.get("www-authenticate") ?? "");
    return prelaunch ? pass(name) : fail(name, `${url} returned ${describe(r)}`);
  }));
}

async function checkOpsHealth() {
  const name = "Backend health (ops-health)";
  if (!env.MONITOR_SECRET) return fail(name, "MONITOR_SECRET is not set in the monitor repo");
  const r = await httpRetry(`${SUPABASE_URL}/functions/v1/ops-health`, {
    method: "POST",
    headers: { "x-monitor-secret": env.MONITOR_SECRET, "content-type": "application/json" },
    body: "{}",
  });
  if (r.status !== 200) return fail(name, `ops-health returned ${describe(r)}`);
  let body;
  try { body = JSON.parse(r.text); } catch { return fail(name, "ops-health returned something that is not JSON"); }
  // Only whether there is a reading; the figures stay out of this public log.
  console.log(`database load reading: ${body.health?.database ? "yes" : "no"}`);
  return body.ok ? pass(name) : fail(name, body.problems.join("\n"));
}

async function checkSignIn() {
  const name = "Sign-in, jobs and profile";
  if (!env.MONITOR_EMAIL || !env.MONITOR_PASSWORD || !env.SUPABASE_ANON_KEY) {
    return { name, ok: true, skipped: true, detail: "Monitor account secrets are not set in the monitor repo" };
  }
  const key = env.SUPABASE_ANON_KEY;
  const auth = await httpRetry(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: key, "content-type": "application/json" },
    body: JSON.stringify({ email: env.MONITOR_EMAIL, password: env.MONITOR_PASSWORD }),
  });
  if (auth.status !== 200) return fail(name, `Sign-in failed: ${describe(auth)}`);
  const { access_token: token, user } = JSON.parse(auth.text);
  const headers = { apikey: key, authorization: `Bearer ${token}` };

  const jobs = await httpRetry(`${SUPABASE_URL}/rest/v1/jobs?select=id&status=eq.active&limit=1`, { headers });
  if (jobs.status !== 200) return fail(name, `Loading jobs failed: ${describe(jobs)}`);
  if (JSON.parse(jobs.text).length === 0) return fail(name, "Signed in, but no active jobs came back");

  const profile = await httpRetry(`${SUPABASE_URL}/rest/v1/profiles?select=id&id=eq.${user.id}`, { headers });
  if (profile.status !== 200 || JSON.parse(profile.text).length !== 1) {
    return fail(name, `Loading the profile failed: ${describe(profile)}`);
  }
  // Close this session, or every run would leave one behind.
  await http(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: "POST", headers });
  return pass(name);
}

/**
 * Pure: an unsigned request must be refused by the function itself, in its own
 * words. Any other refusal (a login check in front of it) would turn away the
 * real events too.
 */
export function webhookIsUp(status, text) {
  return (status === 400 || status === 401) && text.startsWith("bad signature");
}

async function checkWebhooks() {
  const hooks = { "Stripe webhook endpoint": "stripe-webhook", "Resend webhook endpoint": "resend-webhook" };
  return Promise.all(Object.entries(hooks).map(async ([name, fn]) => {
    const r = await httpRetry(`${SUPABASE_URL}/functions/v1/${fn}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    return webhookIsUp(r.status, r.text)
      ? pass(name)
      : fail(name, `Unsigned test request got ${describe(r)} (expected the function to answer "bad signature")`);
  }));
}

async function checkSsl() {
  return Promise.all(SSL_HOSTS.map(async (host) => {
    const name = `SSL certificate: ${host}`;
    const days = await certDaysLeft(host);
    if (days === null) return fail(name, `Could not read the certificate for ${host}`);
    return days >= SSL_WARN_DAYS ? pass(name) : fail(name, `${host} certificate expires in ${Math.floor(days)} days`);
  }));
}

async function runChecks() {
  const groups = await Promise.all([checkPages(), checkOpsHealth(), checkSignIn(), checkWebhooks(), checkSsl()]);
  return groups.flat();
}

// ---------- alerts ----------

async function sendEmail(subject, text) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_TO) return console.log("email: not configured");
  const r = await http("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.ALERT_EMAIL_FROM || "TalentSouq Monitor <monitor@talentsouq.it.com>",
      to: env.ALERT_EMAIL_TO.split(",").map((s) => s.trim()),
      subject,
      text,
    }),
  });
  let why = "";
  try { why = JSON.parse(r.text).message ?? ""; } catch { /* not JSON */ }
  console.log(`email: ${r.status === 200 ? "sent" : `failed (HTTP ${r.status}) ${why}`}`);
  return r.status === 200;
}

async function sendPush(title, text, priority = "default", tags = "") {
  if (!env.NTFY_TOPIC) return console.log("push: not configured");
  const r = await http(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
    method: "POST",
    headers: { Title: title, Priority: priority, Tags: tags },
    body: text,
  });
  console.log(`push: ${r.status === 200 ? "sent" : `failed (HTTP ${r.status})`}`);
  return r.status === 200;
}

async function notify(kind, subject, text) {
  const priority = kind === "down" ? "high" : "default";
  const tags = kind === "down" ? "rotating_light" : kind === "up" ? "white_check_mark" : "information_source";
  await Promise.all([sendEmail(subject, text), sendPush(subject, text, priority, tags)]);
}

// ---------- state ----------

function loadState() {
  if (!existsSync(STATE_FILE)) return { checks: {} };
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return { checks: {} }; }
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

/** Pure: given the old state and new results, return the new state and what to announce. */
export function decide(state, results, now = new Date().toISOString()) {
  const next = { ...state, checks: { ...state.checks } };
  const down = [];
  const up = [];
  for (const r of results) {
    const prev = next.checks[r.name] ?? { fails: 0, alerted: false };
    if (r.ok) {
      if (prev.alerted) up.push({ ...r, since: prev.since });
      delete next.checks[r.name];
    } else {
      const fails = prev.fails + 1;
      const cur = { fails, alerted: prev.alerted, since: prev.since ?? now, detail: r.detail };
      if (!prev.alerted && fails >= FAILS_BEFORE_ALERT) {
        cur.alerted = true;
        down.push(r);
      }
      next.checks[r.name] = cur;
    }
  }
  return { next, down, up };
}

// ---------- modes ----------

/** Pure: is there a failure that nobody has been told about yet? */
export function needsRecheck({ next, down }) {
  return down.length === 0 && Object.values(next.checks).some((c) => !c.alerted);
}

async function look(state) {
  const results = await runChecks();
  for (const r of results) console.log(`${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  return { results, ...decide(state, results) };
}

async function check() {
  let seen = await look(loadState());
  if (needsRecheck(seen) && seen.up.length === 0) {
    console.log("checking again in 2 minutes");
    await new Promise((r) => setTimeout(r, RECHECK_MS));
    seen = await look(seen.next);
  }
  const { results, next, down, up } = seen;
  if (down.length) {
    const subject = down.length === 1 ? `🔴 TalentSouq: ${down[0].name}` : `🔴 TalentSouq: ${down.length} problems`;
    const text = down.map((r) => `${r.name}\n${r.detail}`).join("\n\n")
      + "\n\nWhat to do: docs/launch-readiness/RUNBOOK.md in the karehan repo.";
    await notify("down", subject, text);
  }
  if (up.length) {
    const subject = up.length === 1 ? `✅ Recovered: ${up[0].name}` : `✅ TalentSouq: ${up.length} problems cleared`;
    await notify("up", subject, up.map((r) => `${r.name} is working again (failing since ${r.since}).`).join("\n"));
  }
  next.skipped = results.filter((r) => r.skipped).map((r) => r.name);
  saveState(next);
}

async function daily() {
  const state = loadState();
  const open = Object.entries(state.checks).filter(([, c]) => c.alerted);
  const subject = open.length ? `TalentSouq daily: ${open.length} problem(s) still open` : "TalentSouq daily: all green";
  const text = open.length
    ? open.map(([name, c]) => `${name} (since ${c.since})\n${c.detail}`).join("\n\n")
    : "Every production check passed. If this email stops arriving, the monitor itself is down.";
  const skipped = (state.skipped ?? []).length
    ? `\n\nNot checked (setup missing): ${state.skipped.join(", ")}` : "";
  // Email only: the daily note shouldn't buzz a phone.
  await sendEmail(subject, text + skipped);
}

async function testAlert() {
  await notify("info", "TalentSouq monitor: test alert",
    "This is a test. If you can read it, alerts reach you on this channel.");
}

const mode = process.argv[2] ?? "check";
if (import.meta.url === `file://${process.argv[1]}`) {
  const run = { check, daily, "test-alert": testAlert }[mode];
  if (!run) { console.error(`unknown mode: ${mode}`); process.exit(2); }
  await run();
}
