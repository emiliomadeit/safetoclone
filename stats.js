// Simple visitor counts, so we can tell which places (Reddit, Hacker News, Google...) bring people.
// Stores only totals per day: no IP addresses, no cookies, nothing about who the visitor is.
// Kept in the INSTAGRAM KV store under keys "stats:YYYY-MM-DD". Read them at safetoclone.com/api/stats.
// Counts are rough: two visits in the same instant can overwrite each other. Good enough to compare sources.

export const EVENTS = ["home", "repo_page", "repos_page", "check", "check_fail", "check_busy", "copy_link", "image", "signup", "signup_home", "signup_result", "signup_repo", "watch_request", "watch_signup", "agent_mcp", "agent_api", "nl_love", "nl_good", "nl_soso"];
// check_fail: a check on the home page that showed an error instead of a grade (wrong link, GitHub busy...).
// check_busy: the part of check_fail that was a busy day (our limit or GitHub's), not a wrong link. Counted in check_fail too.
// nl_love / nl_good / nl_soso: taps on the rating at the bottom of the newsletter. Email apps may open links by
// themselves, so these are rough.
// AI agents checking a repo: agent_mcp is a get_safety_scores or check_repo call on /mcp, agent_api a call to
// /api/check. Agents often look like bots, so these two skip the bot filter.
// watch_request: someone asked, under a report, to hear when alerts launch, and we emailed them a confirmation. watch_signup: they
// confirmed from that email, the real sign-up. A separate list from the newsletter, so never counted as signup, which HQ reads as subscribers.
// signup counts every new subscriber (HQ reads it). signup_home, signup_result and signup_repo also say which
// box they used: the email band on the home page, the box under a check result, or the box on a repo page.
const AGENT_EVENTS = ["agent_mcp", "agent_api"];
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python|headless/i;
const day = (d = new Date()) => d.toISOString().slice(0, 10);

// Where the visitor came from: a ?ref= tag we put on our own links (?ref=reddit), or the site that linked here.
export function sourceOf(request) {
  const url = new URL(request.url);
  const tag = (url.searchParams.get("ref") || url.searchParams.get("utm_source") || "").toLowerCase();
  if (/^[a-z0-9_.-]{1,30}$/.test(tag)) return tag;
  try {
    const host = new URL(request.headers.get("Referer") || "").hostname.replace(/^www\./, "");
    if (host && host !== "safetoclone.com" && /^[a-z0-9.-]{1,60}$/.test(host)) return host;
  } catch {}
  return "";
}

// Every counted event is a write to the KV store, and the same store holds the newsletter's "already sent" lock and the
// approve-button tokens. The free plan allows 1,000 writes a day, so a busy day (or someone flooding us) must not use them all up.
// Past SAMPLE_FROM events in a day an event is only counted by chance, and counts for what it stands for (about 1 in 10 counts
// for 10), so the totals stay about right while writes grow slowly (roughly 800 even at 10,000 events). Signups are always counted.
const SAMPLE_FROM = 150;
// `event` is one name, or a list of names for one thing that happened (a signup and its box). A list is saved in one go:
// counted one by one, the second save would overwrite the first.
export async function count(env, request, event, source = "", random = Math.random) {
  const events = [].concat(event);
  if (!env?.INSTAGRAM || !events.every((e) => EVENTS.includes(e))) return;
  if (!AGENT_EVENTS.includes(events[0]) && BOT.test(request.headers.get("User-Agent") || "")) return;
  const key = `stats:${day()}`;
  const s = (await env.INSTAGRAM.get(key, "json")) || { events: {}, sources: {} };
  const total = Object.values(s.events).reduce((a, b) => a + b, 0);
  let weight = 1;
  if (total > SAMPLE_FROM && !events[0].startsWith("signup")) {
    if (random() >= SAMPLE_FROM / total) return;
    weight = Math.round(total / SAMPLE_FROM);
  }
  for (const e of events) s.events[e] = (s.events[e] || 0) + weight;
  if (source && Object.keys(s.sources).length < 200) s.sources[source] = (s.sources[source] || 0) + weight;
  await env.INSTAGRAM.put(key, JSON.stringify(s), { expirationTtl: 400 * 86400 });
}

// The browser tells us about things that happen on the page. POST /api/hit {"event":"check"}
export async function hit(request, env) {
  if (request.method !== "POST") return new Response("Use POST", { status: 405 });
  const { event } = await request.json().catch(() => ({}));
  if (!["check", "check_fail", "check_busy", "copy_link", "image"].includes(event)) return new Response("Unknown event", { status: 400 });
  await count(env, request, event).catch(() => {});
  return new Response(null, { status: 204 });
}

// GET /api/stats: the last 30 days, newest first, plus totals.
export async function report(env) {
  const days = [];
  const total = { events: {}, sources: {} };
  for (let i = 0; i < 30; i++) {
    const d = day(new Date(Date.now() - i * 86400000));
    const s = env?.INSTAGRAM ? await env.INSTAGRAM.get(`stats:${d}`, "json") : null;
    if (!s) continue;
    days.push({ day: d, ...s });
    for (const part of ["events", "sources"]) for (const [k, v] of Object.entries(s[part])) total[part][k] = (total[part][k] || 0) + v;
  }
  return new Response(JSON.stringify({ note: "Rough counts, no personal data. Bots are left out, except agent_ counts (AI agents checking repos).", total, days }, null, 2),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
