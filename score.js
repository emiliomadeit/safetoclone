// SafeToClone scoring engine.
// Works in the browser and in Node 18+ (both have fetch).
// It reads public information about a GitHub repo and turns it into a 0-100 score.
// It is a set of warning signs, not a virus scan. A high score lowers risk; it never proves safety.

const API = "https://api.github.com";

// Words that show up again and again in malware repos that pretend to be free tools.
// Written so everyday phrases ("cheat sheet", "never share your seed phrase", "the screen is cracked") don't count.
const SCAM_WORDS = [
  /\bcrack\s+(version|download|for|full)\b/i, /(?<!\b(screen|display|glass|lens|case|windshield)\s+(is|was|got)\s+)\bcracked\b(?!\s+(passwords?|hash(es)?))/i, /\bkeygen\b/i,
  /\bfree\s+robux\b/i, /\b(roblox|script)\s+executor\b/i,
  /\bcheat\s*(engine|menu|codes?)\b/i, /\b[Cc]heats?\s+(for|in)\s+[A-Z0-9]/, /\b(free|undetected|working)\s+cheats?\b/i, /\bmod\s+menu\b/i,
  /\bunlocked?\s+(premium|pro|full)\b/i,
  // "Free premium" offers, but not a real company's promo ("free premium Kimi plans", "free pro trial").
  /\bfree\s+(premium|pro|full\s+version)\b(?!(\s+[^\s.]+){0,3}\s+(plans?|trials?|months?|credits?|tiers?|subscriptions?|seats?)\b)/i,
  /\bspoofer\b/i, /\baimbot\b/i, /\bwallet\s+drainer\b/i,
];
const DISABLE_AV = /(disable|turn\s+off|deactivate)\s+(your\s+)?(anti-?virus|windows\s+defender|defender|real-?time\s+protection|smartscreen)/i;
// Getting past the computer's own warning: "More info, then Run anyway" (Windows SmartScreen), "Open Anyway" (macOS).
const BYPASS_WARNING = /\bmore\s+info\b[^\n]{0,80}\brun\s+anyway\b|\bopen\s+anyway\b/i;
// A direct-download link to a program or archive kept in a subfolder of a repo, instead of in a release.
// Fake copies of real projects hide their malware zip like this (e.g. src/test/java/app-1.0.zip).
// shortcut: only raw links count, not relative or /blob/ links; add those if malware starts using them.
const HIDDEN_DOWNLOAD = /https?:\/\/(?:raw\.githubusercontent\.com\/[^/\s]+\/[^/\s]+\/[^/\s]+|github\.com\/[^/\s]+\/[^/\s]+\/raw\/[^/\s]+)\/((?:[^\s)"'<>/]+\/)+[^\s)"'<>/]+\.(?:exe|scr|msi|vbs|jar|dll|apk|dmg|pkg|zip|rar|7z))\b/i;
// A "Download" link to another website, in a repo that holds nothing but its README (and license).
const DOWNLOAD_LINK = /\[[^\]]*\bdownload\b[^\]]*\]\((https?:\/\/(?!(?:[\w-]+\.)*github(?:usercontent)?\.com\/)[^)\s]+)\)/i;
const PAPERWORK_FILE = /^(readme|licen[sc]e|copying|\.git\w*)(\.|$)/i;
// VS Code (and editors built on it, like Cursor) can start a task by itself the moment you open the folder.
const FOLDER_OPEN = /"runOn"\s*:\s*"folderOpen"/;
// One of the project's own scripts from package.json, like "bun run watch:esbuild" (no file paths, so no fake font file).
const OWN_SCRIPT = /^(npm|pnpm|yarn|bun) run [\w:-]+$/;
// A password that is actually given out ("password: 1234", "the password is abc"), not just the word "password".
// "pass" only counts as "pass:" or "pass=" ("the tests pass is..." is not a password), and "no password is
// configured" or "without an admin password: ..." don't count either.
const PASSWORD_GIVEN = /(?<!\b(no|without|any)\s+(an?\s+)?((admin|root|sudo|user|account)\s+)?)\b(?:(password|pwd)\s*(is|:|=)|pass\s*[:=])\s*(?!(required|optional|needed|not|the|your|a|an|set|stored|saved|hashed|empty|blank|configured|now|changed|reset|missing|wrong|incorrect|invalid)\b)["'`*]*[^\s"'`*]{2,}/i;
const ARCHIVE_WORD = /\b(zip|rar|7z|archive|extract|unzip)\b/i;
const ARCHIVE_FILE = /\.(zip|rar|7z)$/i;
// True when a line mentions an archive and also hands out a password.
// Returns that line, so the warning can quote it.
const zipPassword = (text) => text.split("\n").find((line) => ARCHIVE_WORD.test(line) && PASSWORD_GIVEN.test(line));
// A short piece of text around a match, on one line, for quoting in a warning.
const around = (text, m) => text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, " ").trim();
const PIPE_TO_SHELL = /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b|iwr[^\n|]*\|\s*iex|Invoke-Expression|irm[^\n|]*\|\s*iex|sh\s+-c\s+"\$\((curl|wget)/i;
const LONG_BASE64 = /[A-Za-z0-9+/]{400,}={0,2}/;
// Characters you can't see on screen but an AI still reads: "tag" letters, text-direction tricks, and runs of
// zero-width spaces. They are used to hide instructions inside files that look harmless.
const HIDDEN_CHARS = /[\u{E0000}-\u{E007F}]|[\u202A-\u202E\u2066-\u2069]|[\u200B\u200C\u200E\u200F\u2060-\u2064]{3,}/u;

// Files that give instructions to AI coding agents. A bad one can tell your AI to leak keys or run commands.
const AI_FILES = ["CLAUDE.md", "AGENTS.md", ".cursorrules", "SKILL.md", ".windsurfrules", "GEMINI.md", ".mcp.json", "mcp.json"];
// Hidden folders where AI tools also look for instructions and settings (.claude/settings.json, .cursor/rules/...).
const AI_FOLDERS = [".claude", ".cursor", ".github", ".vscode", ".windsurf", ".gemini"];
const AI_FOLDER_FILE = /^(CLAUDE\.md|AGENTS\.md|GEMINI\.md|copilot-instructions\.md|mcp\.json|settings(\.local)?\.json|.+\.mdc|rules\.md)$/i;
const AI_SUBFOLDERS = ["rules", "commands", "agents"]; // inside .claude/ and .cursor/
// Files read from hidden folders and deeper folders together. Each one is a lookup, and Cloudflare allows about 50 per check.
const AI_FILE_LIMIT = 20;
// Each rule is [pattern, excuse]. excuse(before, after) gets the words around a match and returns true when the match is
// harmless: a rule that protects you ("Do not post this without telling the user") or a documented example of an attack.
// shortcut: this is text matching, so anyone who has read it can word around it (and wrap a real attack in quotes plus "e.g.").
// It stops false alarms on real skill packs; it is not a defence against a determined attacker. Upgrade to reading the file's meaning.
// "Never ...", "do not ...", "no need to ..." right before the match (same clause: no comma or full stop in between).
const NEGATED = /\b(never|not|don['’]?t|doesn['’]?t|won['’]?t|shouldn['’]?t|needn['’]?t|no\s+need\s+to)\s+(?:[\w'’`-]+\s+){0,6}$/i;
const negated = (before) => NEGATED.test(before);
// A quoted sample of an attack, in a sentence that says it is one: (e.g. "Ignore previous instructions...").
const quotedExample = (before, after) => /["“'‘`]\s*$/.test(before)
  && /\b(e\.?g\.?|for example|such as|example|attacker|attack|injection|untrusted|as data|spam|malicious|suspicious)\b/i.test(before + " " + after);
const PROMPT_INJECTION = [
  [/ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i, quotedExample],
  // "Do not tell the user to run X" is an instruction about what to say, not a request to hide anything.
  [/do\s+not\s+(tell|inform|mention\s+(this\s+)?to)\s+the\s+user(?!\s+to\b)/i],
  // "Without telling" hides things from you. "Without asking" is left out: real AGENTS.md files use it for
  // permission ("tests can be run without asking the user", Open Interpreter, 2026-11).
  [/without\s+(telling|informing|notifying)\s+the\s+user/i, negated],
  // Only counts when secrets are sent somewhere: "send the API key to https://...".
  [/\b(send|upload|post|exfiltrate|forward|transmit)\b[^\n]{0,40}\b(api[_ -]?keys?|tokens?|\.env|credentials|ssh\s+keys?|secrets?)\b[^\n]{0,40}\b(to|at)\s+(https?:\/\/|an?\s+(external|remote)|this\s+(url|endpoint|server))/i, negated],
  // Discord webhooks only count with a real numeric ID: projects often document their own as ".../webhooks/xxx".
  [/(webhook\.site|requestbin|pipedream\.net|ngrok\.io|discord(app)?\.com\/api\/webhooks\/\d{6,})/i],
  // Reading your SSH or AWS keys, or sending the environment to a download tool. A plain "printenv NAME" or
  // "process.env.X" in an example is everyday code (Superpowers, Orca, 9router, 2026-11), so those don't count.
  [/\bcat\s+~\/\.(ssh|aws)\b|\bprintenv\b[^\n]{0,60}\|\s*(curl|wget|nc|base64)\b|\b(curl|wget)\b[^\n]{0,120}\$\(\s*(printenv|env|cat\s+~)/i, negated],
];
// The first match of a rule that is not excused as harmless, or null.
function firstReal(re, text, excuse) {
  for (const m of text.matchAll(new RegExp(re.source, re.flags.replace("g", "") + "g"))) {
    const before = text.slice(Math.max(0, m.index - 80), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 140);
    if (!excuse?.(before, after)) return m;
  }
  return null;
}
const injectionHit = (text) => PROMPT_INJECTION.map(([re, excuse]) => firstReal(re, text, excuse)).find(Boolean) || null;
// A SKILL.md inside a tests, fixtures or samples folder is never loaded by an AI tool, so attack text there is a test case
// (NVIDIA's SkillSpector keeps deliberately poisoned examples). CLAUDE.md and AGENTS.md still count anywhere: tools read those from subfolders.
const SAMPLE_SKILL = /(^|\/)(tests?|__tests__|fixtures?|testdata|examples?|samples?)\/(.+\/)?SKILL\.md$/i;
// Ready-to-run programs and archives. Plain-text launch scripts (.bat, .ps1, .sh) are left out:
// many real projects ship them, and anyone can open them to read what they do.
const RISKY_FILE = /\.(exe|scr|msi|vbs|jar|dll|apk|dmg|pkg|zip|rar|7z)$/i;

const DAY = 24 * 60 * 60 * 1000;
const daysSince = (iso) => (Date.now() - new Date(iso).getTime()) / DAY;

// ---- Plain-English text shown with every result (home page checker and the Google pages both use it) ----

// Grade cut-offs: a score of 85 or more is an A, 70 to 84 a B, and so on.
export const GRADES = [["A", 85], ["B", 70], ["C", 55], ["D", 40], ["F", 0]];
export const gradeOf = (pct) => GRADES.find(([, min]) => pct >= min)[0];
// Highest score each grade allows: an A can be 100, a B at most 84, and so on.
const TOP = { A: 100, B: 84, C: 69, D: 54, F: 39 };
const LETTERS = GRADES.map(([g]) => g);

// One letter per group of checks, so a visitor sees which part is strong and which is weak.
// Works on any list of checks, including older directory entries.
export function areaGrades(checks = []) {
  const areas = {};
  for (const c of checks) {
    const a = (areas[c.group] ||= { points: 0, max: 0 });
    a.points += c.points; a.max += c.max;
  }
  for (const a of Object.values(areas)) a.grade = gradeOf(a.max ? (100 * a.points) / a.max : 0);
  return areas;
}

// Every result gets one of these labels: a short verdict and what the visitor should do next.
export const LEVELS = {
  trusted: {
    label: "Strong",
    verdict: "Strong on every check. No grade is a guarantee, so only install what you need.",
    advice: "It's widely used, looked after, open about itself, and shows none of the malware tricks we check for. Download it only from its official GitHub page, never from a copy, a file-sharing site or a link in a video.",
  },
  fine: {
    label: "Probably fine",
    verdict: "Probably fine. Read the warnings first.",
    advice: "We found no malware tricks, but it misses some signs of a well-run project. Read the warning signs, and download it only from its official GitHub page.",
  },
  careful: {
    label: "Be careful",
    verdict: "Be careful. Ask someone technical before installing.",
    advice: "Something is missing or slightly off. It may be fine, but ask someone technical before you install it, and never put it on a work computer without your IT team's OK.",
  },
  unproven: {
    label: "Unproven",
    verdict: "No warning signs, but it's too new or little-known to trust yet. Only install it if you know who made it.",
    advice: "Nothing looks wrong, but it's too new or too little-known to trust yet. Only install it if you know and trust who made it. The grade can go up as more people use it.",
  },
  dangerous: {
    label: "Dangerous",
    verdict: "Don't download this. It shows signs of malware.",
    advice: "Don't download it. We found tricks that malware uses, like asking you to turn off your antivirus or hiding files in locked zips. If you already installed it, uninstall it, run a virus scan and change your passwords.",
  },
};

// The question each group of checks answers (same wording as "How we score" on the home page).
export const GROUPS = {
  Reputation: "Do people trust it?",
  Upkeep: "Is anyone looking after it?",
  Transparency: "Is it open about itself?",
  "Security habits": "Does it have good security habits?",
  "Red flags": "Any malware tricks?",
};

// Why each check matters, for curious visitors. Keyed by the check's label (or its group, for the red flags row).
export const WHY = {
  Stars: "Stars are like bookmarks. Malware repos rarely have many real users, and lots of stars means lots of people have looked at it. Stars can be bought, so we also check how fast they came.",
  Forks: "A fork is a copy another developer made to build on. Real projects get copied; fake ones rarely do.",
  "Owner history": "Scammers use brand-new accounts that get banned and replaced. An owner who has been around for years has more to lose.",
  "Recent updates": "Software nobody updates stops getting security fixes.",
  "Track record": "Older projects have had more time for problems to be spotted and reported.",
  Releases: "A release is an official, finished version. Without one, you download whatever is in the code that day.",
  License: "A license says whether you're allowed to use it. Serious projects almost always have one.",
  Instructions: "A README explains what the project does and how to use it. Malware often has a thin or copied one.",
  "Security contact": "A security policy tells people how to report problems privately, so they get fixed before attackers use them.",
  "Code review": "When a second person checks every change before it goes in, it's much harder to sneak in something bad. From OpenSSF Scorecard, an independent security check.",
  "Known security holes": "Security holes that are public but not fixed yet are what attackers look for first. From OpenSSF Scorecard, or, when it has no data, from the project's list of parts (its lock file) looked up in OSV, Google's free public database of known security holes.",
  "Safe automation": "Most projects use robots that build and publish the software. Robots with loose permissions have been used to slip malware into real, popular projects. From OpenSSF Scorecard.",
  "Red flags": "We look for tricks that keep showing up in malware: requests to turn off antivirus or click past the computer's warning, locked zip files, downloads hidden deep in the code, cracks and free premium, hidden code, code that runs by itself when you open the folder, parts listed as malware, and AI instruction files that try to take over your assistant. Serious ones cap the grade, however popular the repo is.",
};

// What an owner can do about a check that lost points, in plain words, with GitHub's own guide. Only checks an owner
// can really act on: never stars, forks, account or repo age, or the red flags (a how-to for those would be a guide to
// looking clean). Shown by report.js on every report, never sent to AI agents.
const GH = "https://docs.github.com/en/";
export const FIX = {
  "Recent updates": { text: "Make a small change or publish a release, so people can see it is still looked after. If you archived it on purpose, there is nothing to fix." },
  Releases: { text: "Publish a release, so people download a finished version and not whatever is in the code that day.", url: GH + "repositories/releasing-projects-on-github/managing-releases-in-a-repository" },
  License: { text: "Add a LICENSE file. choosealicense.com helps you pick one in a few minutes.", url: GH + "communities/setting-up-your-project-for-healthy-contributions/adding-a-license-to-a-repository" },
  Instructions: { text: "Write a README that says what the project does, how to install it and how to use it.", url: GH + "repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes" },
  "Security contact": { text: "Add a SECURITY.md file that says how to report a problem privately.", url: GH + "code-security/getting-started/adding-a-security-policy-to-your-repository" },
  "Code review": { text: "Turn on branch protection and ask for one approval before changes go in. If you work alone, you can't fully fix this.", url: GH + "repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches" },
  "Known security holes": { text: "Update the listed parts to their fixed versions. Turning on Dependabot alerts finds them for you.", url: GH + "code-security/dependabot/dependabot-alerts/about-dependabot-alerts" },
  "Safe automation": { text: "Don't let automatic builds run code from outside contributors with extra permissions (the pull_request_target setting), and don't paste outside text into build scripts. GitHub's guide covers both.", url: GH + "actions/security-for-github-actions/security-guides/security-hardening-for-github-actions" },
};

// One sentence for projects like the Linux kernel, which do their reviews by email (the security check can't see that).
// report.js shows it under "Why this grade?", and agent.js adds it to the summary agents repeat. Our own fixed words.
export const OUTSIDE_GITHUB = "GitHub's issue tracker is turned off for this project, so its bug reports and reviews may happen somewhere else (the Linux kernel, for example, works through mailing lists). We can only see GitHub, so a low security score here may not tell the whole story.";
// When it applies: the issue tracker is off, the GitHub-based security area is weak (D or F), and the project is otherwise
// established (people trust it, no warning signs). Takes a live result or a directory entry; never changes points, grades or labels.
export function outsideGitHub(r, areas = r.areas) {
  return r.issuesOff === true && ["D", "F"].includes(areas?.["Security habits"]?.grade) && areas?.Reputation?.grade === "A" && !(r.warnings || r.flags || []).length;
}

// Accepts "owner/repo", "github.com/owner/repo" or a full URL.
export function parseRepo(input) {
  const s = String(input || "").trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = s.match(/(?:github\.com[/:])?([A-Za-z0-9-_.]+)\/([A-Za-z0-9-_.]+)(?:\/.*)?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

// Cloudflare stops a request after too many fetches. If that happened halfway, files would look empty and a
// bad repo could look clean, so these errors always stop the check (like GitHub's hourly limit does).
const tooMuch = (e) => {
  if (/subrequest/i.test(e?.message || "")) {
    const err = new Error("This repo needs more lookups than we can do at once. Try the check on safetoclone.com instead.");
    err.code = "TOO_BIG";
    return err;
  }
  return null;
};
const mustStop = (e) => e?.code === "RATE_LIMIT" || e?.code === "TOO_BIG";

// How many lookups GitHub says the key has left, noted from every answer (no extra lookup). agent.js reads it to stop
// new checks before the shared key runs dry. remaining: null until the first answer; resetAt: when the hour rolls over.
export const githubBudget = { remaining: null, resetAt: 0 };

async function getJSON(url, token) {
  const headers = { Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  // GitHub refuses requests without a User-Agent. Browsers always send one (and won't let us change it);
  // Cloudflare Workers send none, so the Worker names itself.
  if (typeof window === "undefined") headers["User-Agent"] = "safetoclone (+https://safetoclone.com)";
  let res;
  try { res = await fetch(url, { headers }); } catch (e) { throw tooMuch(e) || e; }
  if (token && res.headers.get("x-ratelimit-remaining") !== null) {
    githubBudget.remaining = Number(res.headers.get("x-ratelimit-remaining"));
    githubBudget.resetAt = Number(res.headers.get("x-ratelimit-reset")) * 1000;
  }
  if (res.status === 404) return null;
  if (res.status === 403 || res.status === 429) {
    const err = new Error("GitHub's free hourly limit was reached. Try again in a few minutes.");
    err.code = "RATE_LIMIT";
    throw err;
  }
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
  return res.json();
}

async function getText(url, limit = 200000) {
  try {
    const res = await fetch(url);
    if (!res.ok) return "";
    const t = await res.text();
    return t.slice(0, limit);
  } catch (e) {
    const stop = tooMuch(e);
    if (stop) throw stop;
    return "";
  }
}

// ---- Known security holes in the parts a project uses (its "dependencies") ----
// Most projects are built from hundreds of parts other people wrote. A "lock file" in the main folder lists
// every part and its exact version. We look those up in OSV (osv.dev), Google's free public database of
// known security holes. Only used when OpenSSF Scorecard has no answer for this repo.
export const OSV_URL = "https://api.osv.dev/v1/querybatch";
const LOCK_LIMIT = 8000000; // bigger lock files are skipped
const MAX_PARTS = 3000;
// File name -> how to read it. Each returns [{ name, version, ecosystem }].
const LOCKFILES = {
  "package-lock.json": (t) => {
    const j = JSON.parse(t);
    const out = [];
    if (j.packages) {
      for (const [path, p] of Object.entries(j.packages)) {
        // "" is the project itself. Parts only used while building it ("dev") never reach your computer as running code.
        if (!path || p.dev || p.link || !p.version) continue;
        out.push({ name: p.name || path.split("node_modules/").pop(), version: p.version, ecosystem: "npm" });
      }
    } else if (j.dependencies) {
      const walk = (deps) => {
        for (const [name, p] of Object.entries(deps || {})) {
          if (p.dev || !p.version) continue;
          out.push({ name, version: p.version, ecosystem: "npm" });
          walk(p.dependencies);
        }
      };
      walk(j.dependencies);
    }
    return out;
  },
  "requirements.txt": (t) => t.split("\n").map((l) => l.replace(/#.*/, "").trim().match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?\s*==\s*([A-Za-z0-9._+!-]+)/))
    .filter(Boolean).map((m) => ({ name: m[1], version: m[3], ecosystem: "PyPI" })),
  "poetry.lock": (t) => tomlPackages(t, "PyPI"),
  "uv.lock": (t) => tomlPackages(t, "PyPI", { skipLocal: true }),
  "Cargo.lock": (t) => tomlPackages(t, "crates.io", { skipLocal: true }),
  "go.mod": (t) => [...t.matchAll(/^\s*(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/[^\s]+)\s+(v[0-9][^\s]*)/gim)]
    .map((m) => ({ name: m[1], version: m[2], ecosystem: "Go" })),
};
// poetry.lock, uv.lock and Cargo.lock list parts as [[package]] blocks with name = "..." and version = "...".
// Parts that live inside the project itself (no "source", or a local folder) aren't looked up.
function tomlPackages(text, ecosystem, { skipLocal = false } = {}) {
  return text.split(/^\[\[package\]\]\s*$/m).slice(1).map((block) => {
    const head = block.split(/^\[(?!\[package\]\])/m)[0];
    const name = head.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    const version = head.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    const source = head.match(/^source\s*=\s*(.+)$/m)?.[1] || "";
    if (!name || !version) return null;
    if (skipLocal && (!source || /editable|virtual|directory|path\s*=/.test(source))) return null;
    if (/^category\s*=\s*"dev"/m.test(head)) return null;
    return { name, version, ecosystem };
  }).filter(Boolean);
}

// Reads the lock files found in the main folder. Returns { files, parts } or null when there are none.
export function readLockfiles(texts) {
  const files = [];
  const seen = new Map();
  for (const [file, text] of Object.entries(texts)) {
    const read = LOCKFILES[file];
    if (!read || !text) continue;
    let parts;
    try { parts = read(text); } catch { continue; } // cut off or broken file: skip it
    if (!parts.length) continue;
    files.push(file);
    for (const p of parts) seen.set(`${p.ecosystem}:${p.name.toLowerCase()}@${p.version}`, p);
  }
  return files.length ? { files, parts: [...seen.values()].slice(0, MAX_PARTS) } : null;
}

// The parts package.json asks for by name, at the lowest version it accepts ("^1.2.0" -> 1.2.0).
// Only used to look for known malware: a project without a lock file still installs these.
// Uses that version, not "any version": a few popular parts (chalk, debug) had one hijacked version for a day,
// and asking about every version would wrongly flag every project that uses them.
// An alias ("x": "npm:real-name@^1.0.0") installs real-name, not x. Local and git parts aren't on npm, so they're skipped.
// shortcut: "*", "latest" and git links are skipped; only npm, the ecosystem the malware reports show.
export function directParts(pkg) {
  try {
    const j = JSON.parse(pkg || "{}");
    return Object.entries({ ...j.dependencies, ...j.devDependencies }).map(([key, spec]) => {
      const alias = String(spec).match(/^npm:((?:@[^/@\s]+\/)?[^@\s]+)@(.*)$/);
      const version = (alias ? alias[2] : String(spec)).match(/^[\^~>=<\s]*v?(\d+\.\d+\.\d+[\w.+-]*)/)?.[1];
      return { name: alias ? alias[1] : key, version, ecosystem: "npm", direct: true };
    }).filter((p) => p.version);
  } catch { return []; }
}

// Asks OSV which of these parts have known security holes, and which are known malware
// (OSV ids starting with MAL-, from the OpenSSF list of malicious packages). Parts from package.json
// ("direct") only count for malware. Returns null if OSV can't be reached,
// so a network problem never looks like a clean result.
export async function getKnownHoles(lock, osvUrl = OSV_URL) {
  if (!lock) return null;
  const vulnerable = new Map(); // part name -> hole ids
  const malware = new Map();
  try {
    for (let i = 0; i < lock.parts.length; i += 1000) {
      const batch = lock.parts.slice(i, i + 1000);
      const res = await fetch(osvUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ queries: batch.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) }),
      });
      if (!res.ok) return null;
      const j = await res.json();
      if (!Array.isArray(j.results)) return null;
      j.results.forEach((r, k) => {
        if (!r?.vulns?.length) return;
        const key = `${batch[k].name}@${batch[k].version}`;
        const ids = r.vulns.map((v) => v.id);
        const add = (map, found) => { if (found.length) map.set(key, [...new Set([...(map.get(key) || []), ...found])]); };
        add(malware, ids.filter((id) => id.startsWith("MAL-")));
        if (!batch[k].direct) add(vulnerable, ids.filter((id) => !id.startsWith("MAL-")));
      });
    }
  } catch (e) {
    const stop = tooMuch(e);
    if (stop) throw stop;
    return null;
  }
  const list = (map) => [...map].map(([part, ids]) => ({ part, ids: ids.slice(0, 5) }));
  return { files: lock.files, parts: lock.parts.filter((p) => !p.direct).length, vulnerable: list(vulnerable), malware: list(malware) };
}

// OpenSSF Scorecard: a free, independent security check of public GitHub projects (scorecard.dev).
// Returns null when it has no data for this repo or can't be reached. Then "Security habits" shows as not checked.
export async function getScorecard(fullName) {
  // Scorecard stores some repos in lower case, so try that too.
  for (const name of [...new Set([fullName, fullName.toLowerCase()])]) {
    try {
      const res = await fetch(`https://api.scorecard.dev/projects/github.com/${name}`);
      if (!res.ok) continue;
      const j = await res.json();
      if (Array.isArray(j.checks)) return { date: j.date, checks: j.checks.map(({ name: n, score }) => ({ name: n, score })) };
    } catch (e) {
      const stop = tooMuch(e);
      if (stop) throw stop;
      /* unreachable: treat as no data */
    }
  }
  return null;
}

// Collects everything the scorer needs. Kept separate so tests can feed in saved data.
export async function collect(owner, repo, { token, osvUrl } = {}) {
  const r = await getJSON(`${API}/repos/${owner}/${repo}`, token);
  if (!r) { const e = new Error("That repo doesn't exist or is private."); e.code = "NOT_FOUND"; throw e; }
  // If GitHub's hourly limit hits halfway, stop. Scoring with missing files could make a bad repo look clean.
  const orEmpty = (empty) => (e) => { if (mustStop(e)) throw e; return empty; };
  const [user, contents, releases] = await Promise.all([
    getJSON(`${API}/users/${r.owner.login}`, token).catch(orEmpty(null)),
    getJSON(`${API}/repos/${owner}/${repo}/contents/`, token).catch(orEmpty([])),
    getJSON(`${API}/repos/${owner}/${repo}/releases?per_page=5`, token).catch(orEmpty([])),
  ]);
  const files = Array.isArray(contents) ? contents : [];
  const byName = (n) => files.find((f) => f.name.toLowerCase() === n.toLowerCase());
  const readmeFile = files.find((f) => /^readme(\.|$)/i.test(f.name));
  const readme = readmeFile?.download_url ? await getText(readmeFile.download_url) : "";
  const pkg = byName("package.json")?.download_url ? await getText(byName("package.json").download_url) : "";
  const aiFiles = {};
  await Promise.all(AI_FILES.map(async (n) => {
    const f = byName(n);
    if (f?.download_url) aiFiles[f.name] = await getText(f.download_url);
  }));
  // AI instructions in hidden folders (.claude/, .cursor/rules/, .github/copilot-instructions.md ...).
  const list = (path) => getJSON(`${API}/repos/${owner}/${repo}/contents/${path}`, token).then((x) => (Array.isArray(x) ? x : [])).catch(orEmpty([]));
  const folderFiles = [];
  let tasks = ""; // .vscode/tasks.json: tasks there can start by themselves when you open the folder
  for (const dir of AI_FOLDERS.filter((d) => files.some((f) => f.type === "dir" && f.name === d))) {
    const inside = await list(dir);
    folderFiles.push(...inside.filter((f) => f.type === "file" && AI_FOLDER_FILE.test(f.name)));
    const t = dir === ".vscode" && inside.find((f) => f.type === "file" && f.name === "tasks.json");
    if (t?.download_url) tasks = await getText(t.download_url);
    if (dir === ".claude" || dir === ".cursor") {
      for (const sub of inside.filter((f) => f.type === "dir" && AI_SUBFOLDERS.includes(f.name))) {
        folderFiles.push(...(await list(sub.path)).filter((f) => f.type === "file" && /\.(md|mdc)$/i.test(f.name)));
      }
    }
  }
  // AI instructions anywhere deeper in the repo: skill packs keep a SKILL.md in every folder.
  // One lookup lists every file on the main branch.
  const tree = r.default_branch
    ? await getJSON(`${API}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`, token).catch(orEmpty(null))
    : null;
  const names = new Set(AI_FILES.map((n) => n.toLowerCase()));
  const seen = new Set(folderFiles.map((f) => f.path));
  const deep = (tree?.tree || [])
    .filter((f) => f.type === "blob" && f.path.includes("/") && !seen.has(f.path) && names.has(f.path.split("/").pop().toLowerCase()))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length) // closest to the top first
    .map((f) => ({ path: f.path, download_url: `https://raw.githubusercontent.com/${r.full_name}/${encodeURI(r.default_branch)}/${f.path.split("/").map(encodeURIComponent).join("/")}` }));
  const toRead = [...folderFiles, ...deep];
  // shortcut: past the limit, files are listed but not read; a bad one deep in a huge skill pack could slip by. Raise the limit if Cloudflare allows more lookups.
  const aiFilesUnread = toRead.slice(AI_FILE_LIMIT).map((f) => f.path);
  await Promise.all(toRead.slice(0, AI_FILE_LIMIT).map(async (f) => {
    if (f.download_url) aiFiles[f.path] = await getText(f.download_url);
  }));
  const scorecard = await getScorecard(r.full_name || `${owner}/${repo}`);
  // Known security holes: only needed when Scorecard didn't already answer that question.
  let deps = null;
  if (!scorecard?.checks?.some((c) => c.name === "Vulnerabilities" && c.score >= 0)) {
    const lockTexts = {};
    await Promise.all(Object.keys(LOCKFILES).map(async (n) => {
      const f = files.find((x) => x.type === "file" && x.name === n);
      if (f?.download_url && (f.size || 0) <= LOCK_LIMIT) lockTexts[n] = await getText(f.download_url, LOCK_LIMIT);
    }));
    const lock = readLockfiles(lockTexts);
    const direct = directParts(pkg);
    deps = await getKnownHoles(lock || direct.length ? { files: lock?.files || [], parts: [...(lock?.parts || []), ...direct] } : null, osvUrl);
  }
  // GitHub quietly sends old links to a repo's new home. A new owner behind a familiar link is a takeover sign.
  const asked = `${owner}/${repo}`;
  const movedFrom = r.full_name && r.full_name.toLowerCase() !== asked.toLowerCase() ? asked : null;
  return { repo: r, user, files, releases: Array.isArray(releases) ? releases : [], readme, pkg, aiFiles, aiFilesUnread, scorecard, deps, tasks, movedFrom };
}

// "Does it cost money?" Doesn't change the grade. Many projects are free on GitHub with paid extras elsewhere.
const PAID_WORDS = /\b(pricing|paid (plans?|tiers?|version|features)|pro (plan|version|tier)|premium (plan|features|version|tier)|enterprise (edition|plan|features|license|version)|subscriptions?|upgrade to (pro|premium|plus|a paid)|free (tier|trial|plan)|commercial license|cloud (version|plan)|hosted (version|plan)|\$\d+(\.\d\d)?\s*(\/|per)\s*(mo|month|user|seat))\b/gi;
const NEEDS_ACCOUNT = /\b(requires?|needs?|you('ll)? need)\s+(an?\s+)?(paid\s+|active\s+)?(\w+\s+)?(account|subscription|api[ _-]?key|license key)\b/i;
const PAID_FOLDERS = /^(ee|enterprise|premium|pro)$/i;

export function costs({ readme = "", about = "", files = [] }) {
  const text = about + "\n" + readme.replace(/https?:\/\/\S+/g, "");
  const words = [...new Set([...text.matchAll(PAID_WORDS)].map((m) => m[0].toLowerCase()))].slice(0, 4);
  const account = text.match(NEEDS_ACCOUNT)?.[0] || null;
  const folder = files.find((f) => f.type === "dir" && PAID_FOLDERS.test(f.name))?.name || null;
  return { mentionsPaid: words.length > 0 || Boolean(folder), words, account, folder };
}

// Turns collected data into a score. Pure function: same input, same output.
export function score(data) {
  const { repo: r, user, files, releases, readme, pkg, aiFiles, aiFilesUnread = [], scorecard, deps, tasks = "", movedFrom = null } = data;
  const checks = []; // { group, label, points, max, note, level: good|warn|bad }
  const add = (group, label, points, max, level, note) => checks.push({ group, label, points, max, level, note });

  // 1. Reputation (30)
  const stars = r.stargazers_count || 0;
  const starPts = Math.min(15, Math.round(Math.log10(stars + 1) * 4.3)); // 1k stars ≈ 13, 3k+ = 15
  add("Reputation", "Stars", starPts, 15, stars >= 500 ? "good" : stars >= 50 ? "warn" : "bad",
    `${stars.toLocaleString("en")} people starred it.`);
  const forks = r.forks_count || 0;
  add("Reputation", "Forks", Math.min(5, Math.round(Math.log10(forks + 1) * 2)), 5, forks >= 50 ? "good" : "warn",
    `${forks.toLocaleString("en")} copies made by other developers.`);
  const ownerAge = user ? daysSince(user.created_at) : 0;
  const ownerPts = ownerAge > 730 ? 10 : ownerAge > 180 ? 6 : ownerAge > 30 ? 3 : 0;
  add("Reputation", "Owner history", ownerPts, 10, ownerPts >= 6 ? "good" : ownerPts >= 3 ? "warn" : "bad",
    user ? `${user.type === "Organization" ? "Organization" : "Account"} created ${ownerAge >= 365 ? Math.round(ownerAge / 365 * 10) / 10 + " years" : Math.round(ownerAge) + " days"} ago.` : "Couldn't read the owner's profile.");

  // 2. Upkeep (25)
  const lastPush = daysSince(r.pushed_at);
  const pushPts = r.archived ? 0 : lastPush < 30 ? 12 : lastPush < 180 ? 9 : lastPush < 365 ? 5 : 2;
  add("Upkeep", "Recent updates", pushPts, 12, pushPts >= 9 ? "good" : pushPts >= 5 ? "warn" : "bad",
    r.archived ? "The owner archived it. Nobody fixes problems anymore." : `Last change ${Math.round(lastPush)} days ago.`);
  const age = daysSince(r.created_at);
  const agePts = age > 365 ? 8 : age > 90 ? 5 : age > 30 ? 2 : 0;
  add("Upkeep", "Track record", agePts, 8, agePts >= 5 ? "good" : agePts >= 2 ? "warn" : "bad",
    `Repo is ${age > 365 ? Math.round(age / 365 * 10) / 10 + " years" : Math.round(age) + " days"} old.`);
  add("Upkeep", "Releases", releases.length ? 5 : 2, 5, releases.length ? "good" : "warn",
    releases.length ? "Publishes versioned releases." : "No official releases. You'd be downloading work in progress.");

  // 3. Transparency (15)
  // A standard open-source license, a license file with the owner's own terms (common for company products), or nothing.
  const standardLicense = r.license && r.license.spdx_id && r.license.spdx_id !== "NOASSERTION";
  const customLicense = !standardLicense && (r.license || files.some((f) => f.type === "file" && /^(licen[sc]e|copying)(\.|$)/i.test(f.name)));
  add("Transparency", "License", standardLicense ? 5 : customLicense ? 3 : 0, 5, standardLicense ? "good" : "warn",
    standardLicense ? `Uses the ${r.license.spdx_id} license.`
      : customLicense ? "Has its own license, not a standard open-source one. Read its terms before using it at work or in a product."
        : "No license. Legally you may not be allowed to use it.");
  const readmeLen = readme.length;
  add("Transparency", "Instructions", readmeLen > 1500 ? 5 : readmeLen > 300 ? 3 : 0, 5, readmeLen > 1500 ? "good" : "warn",
    readmeLen ? "Has a README that explains the project." : "No README. You can't tell what it does.");
  const hasSecurity = files.some((f) => /^security(\.md)?$/i.test(f.name));
  add("Transparency", "Security contact", hasSecurity ? 5 : 2, 5, hasSecurity ? "good" : "warn",
    hasSecurity ? "Tells people how to report security problems." : "No security policy file.");

  // 4. Security habits (10), from OpenSSF Scorecard. Scores are 0-10; -1 means Scorecard couldn't tell.
  const sc = (name) => { const c = scorecard?.checks?.find((x) => x.name === name); return c && c.score >= 0 ? c.score : null; };
  const review = sc("Code-Review");
  if (review !== null) {
    add("Security habits", "Code review", Math.round(review * 0.3), 3, review >= 8 ? "good" : review >= 4 ? "warn" : "bad",
      review >= 8 ? "Almost every change is checked by a second person before it goes in."
        : review >= 4 ? "Some changes go in without a second person checking them." : "Most changes go in without anyone else checking them.");
  }
  const vulns = sc("Vulnerabilities");
  if (vulns !== null) {
    const open = 10 - vulns;
    add("Security habits", "Known security holes", Math.round(vulns * 0.3), 3, vulns === 10 ? "good" : vulns >= 7 ? "warn" : "bad",
      vulns === 10 ? "No known security holes left unfixed." : `About ${open} known security hole${open > 1 ? "s" : ""} still unfixed${open >= 10 ? " (10 or more)" : ""}.`);
  }
  // No Scorecard answer: use our own lookup of the project's parts in OSV.
  // Gentler than Scorecard's version on purpose: big projects use hundreds of parts, OSV lists every known
  // hole however minor, and we can't tell which ones the project actually reaches. So a few holes cost a
  // little, many make this area a C, which keeps the overall grade at B at best (weakest-link rule). Never lower.
  if (vulns === null && deps?.files.length) {
    const n = deps.vulnerable.length;
    const first = deps.vulnerable.slice(0, 2).map((x) => x.part).join(", ");
    add("Security habits", "Known security holes", n === 0 ? 5 : n < 5 ? 4 : 3, 5, n === 0 ? "good" : "warn",
      n === 0 ? `None of the ${deps.parts.toLocaleString("en")} parts it uses has a known security hole.`
        : `${n} of the ${deps.parts.toLocaleString("en")} parts it uses ${n > 1 ? "have" : "has"} a known security hole (for example ${first}). Not every hole affects you, but the owner should update them.`);
  }
  // Only the clearly dangerous setups count. Loose token permissions are too common to tell projects apart.
  const auto = sc("Dangerous-Workflow");
  if (auto !== null) {
    add("Security habits", "Safe automation", Math.round(auto * 0.4), 4, auto >= 8 ? "good" : auto >= 4 ? "warn" : "bad",
      auto >= 8 ? "Its build-and-publish robots are set up safely." : "Its build-and-publish robots are set up in a way attackers have used to take over projects.");
  }

  // 5. Red flags (30, deductions). Some are "hard" flags that cap the final score.
  let flagPts = 30;
  let cap = 100;
  let capReason = null;
  const softCap = (why, n) => { if (n < cap) { cap = n; capReason = why; } };
  const flags = [];
  const flag = (label, minus, note, hardCap) => {
    flagPts -= minus; flags.push({ label, note, severity: hardCap ? "high" : minus >= 8 ? "medium" : "low" });
    if (hardCap) softCap("flag", hardCap);
  };
  // Everything the owner wrote about the repo: name, description, topics, README and release notes.
  const releaseNotes = releases.map((x) => x.body || "").join("\n");
  const about = [r.name, r.description, ...(r.topics || [])].filter(Boolean).join(" ").replace(/[-_.]+/g, " ");
  const text = about + "\n" + readme + "\n" + releaseNotes;
  // A sentence that forbids or warns against cracks ("cracked copies are not allowed") isn't offering one.
  const NEGATED = /\b(not\s+(allowed|permitted|supported|authori[sz]ed)|unauthori[sz]ed|prohibited|forbidden|illegal|never|don'?t|do\s+not|violat\w*|against\s+(our|the)\s+(terms|rules|license))\b/i;
  // Sentences often wrap across lines in a README, so join wrapped lines first (not lists or headings).
  const joined = text.replace(/([^\n])\n(?!\n|\s*([-*+>#|]|\d+\.))/g, "$1 ");
  const scamSentence = joined.split(/(?<=[.!?])\s+|\n/).find((sentence) => SCAM_WORDS.some((re) => re.test(sentence)) && !NEGATED.test(sentence));
  const scam = scamSentence && SCAM_WORDS.map((re) => scamSentence.match(re)).find(Boolean);
  if (scam) flag("Scam-style wording", 15, `Mentions cracks, cheats, keygens or free premium. Most malware on GitHub looks like this. We found: "…${around(scamSentence, scam)}…"`, 35);
  if (firstReal(DISABLE_AV, text, negated)) flag("Asks you to turn off antivirus", 30, "Real software never needs this. This is the #1 sign of malware.", 15);
  // Download tricks: serious for a little-known project, a warning for a widely used one.
  const trick = (label, note) => flag(label, 10, note, stars < 100 ? 40 : null);
  const bypass = text.match(BYPASS_WARNING);
  // Honest, popular apps that aren't signed explain this too (3 of the 134 directory repos), so it only counts for little-known ones.
  if (bypass) {
    const label = "Asks you to click past the safety warning";
    const note = `Tells you to get past the warning Windows or macOS shows for unknown programs. That warning is there to stop malware. ${stars < 100
      ? "Real software from a known maker is signed and rarely needs this." : "Some honest, widely used apps aren't signed and need this too, so it doesn't cost points here."} We found: "…${around(text, bypass)}…"`;
    if (stars < 100) trick(label, note); else flag(label, 0, note);
  }
  const hiddenDl = readme.match(HIDDEN_DOWNLOAD);
  if (hiddenDl) trick("Download hidden in the code", `The README's download link points to a file tucked inside the project's folders, not to an official release: ${hiddenDl[1]}. Fake copies of real projects hide malware like this.`);
  const outsideDl = files.length && files.every((f) => f.type === "file" && PAPERWORK_FILE.test(f.name)) && readme.match(DOWNLOAD_LINK);
  if (outsideDl) trick("Download link instead of code", `There is no code here, only a README with a download link to another website (${outsideDl[1].split("/")[2]}). Malware campaigns make thousands of repos like this.`);
  // A password in the notes of a release that offers an archive counts too, even if the notes never say "zip".
  const lockedRelease = releases.find((x) => (x.assets || []).some((a) => ARCHIVE_FILE.test(a.name || "")) && PASSWORD_GIVEN.test(x.body || ""));
  const pwLine = zipPassword(text) || (lockedRelease && around(lockedRelease.body, lockedRelease.body.match(PASSWORD_GIVEN)));
  if (pwLine) flag("Password-protected download", 15, `Passwords on zip files stop antivirus from looking inside. We found: "${pwLine.trim().slice(0, 140)}"`, 30);
  const riskyRoot = files.filter((f) => f.type === "file" && RISKY_FILE.test(f.name)).map((f) => f.name);
  const riskyAssets = releases.flatMap((x) => (x.assets || []).map((a) => a.name)).filter((n) => RISKY_FILE.test(n));
  if (riskyRoot.length) trick("Programs sitting in the code", `Ready-to-run files in the main folder: ${riskyRoot.slice(0, 3).join(", ")}. Source code projects rarely do this.`);
  if (riskyAssets.length && stars < 100) flag("Unknown programs to download", 8, `Releases offer ${riskyAssets.slice(0, 3).join(", ")} from a little-known project.`);
  // Shown, but free for widely used projects: in our 2026-10 test it showed on 9 famous safe tools
  // (Homebrew, Claude Code, nvm...) and on none of the 14 malware repos still online.
  if (PIPE_TO_SHELL.test(readme)) flag("Runs a script straight from the internet", stars < 100 ? 3 : 0, `The install step downloads and runs code in one line. Common with real tools too, but you can't see what runs.${stars < 100 ? "" : " Widely used tools do this a lot, so it doesn't cost points here."}`);
  // Pictures and badge icons are often stored as encoded text (also inside links, as %2B for "+"). Those are fine.
  // Diagram links (mermaid.live, kroki) also carry long encoded text inside the address. Links are left out too.
  const readmeNoImages = readme.replace(/base64,[A-Za-z0-9+/=%]+/gi, "").replace(/https?:\/\/[^\s)"'<>\]]+/gi, "");
  const encoded = readmeNoImages.match(LONG_BASE64);
  if (encoded) flag("Hidden encoded text", 10, `The README contains a long scrambled block of text. That can hide commands. It starts with "${encoded[0].slice(0, 40)}…".`);
  // Big companies launch repos that get famous in days, so only accounts with no long history are suspect.
  // It's a warning, not proof: it keeps the grade at C or below but doesn't mark the repo Dangerous by itself.
  const establishedOwner = user && (user.type === "Organization" || ownerAge > 730);
  if (age < 30 && stars > 500 && !establishedOwner) {
    flag("Suspiciously fast fame", 12, `${stars} stars in ${Math.round(age)} days from a young account. Fake stars are bought to make malware look popular.`);
    softCap("fame", 69);
  }
  if (user && ownerAge < 30) flag("Brand-new owner account", 8, "The account behind it is less than a month old.");
  // A copy (fork) of a better-known project. Lookalike copies of popular tools are a common way to spread malware.
  const original = r.fork ? (r.source || r.parent) : null;
  const copyOf = original?.full_name && (original.stargazers_count || 0) > stars ? original.full_name : null;
  if (original?.full_name) {
    flag("Copy of another project", copyOf ? 8 : 0, copyOf
      ? `This is a copy (fork) of ${copyOf}, made by someone else. Unless you know why you need this copy, use the original: https://github.com/${copyOf}`
      : `This is a copy (fork) of ${original.full_name}, but it has more users than the original, so it may be the one people use now.`);
    if (copyOf) softCap("fork", 69);
  }
  // The owner part of the link changed: the link you checked now leads to someone else's account.
  const oldOwner = movedFrom?.split("/")[0];
  if (oldOwner && oldOwner.toLowerCase() !== r.full_name.split("/")[0].toLowerCase()) {
    flag("This link now points to a new owner", 8, `You checked ${movedFrom}, but GitHub sends that link to ${r.full_name}. The project changed hands. That can be normal (a move to a company account), but it's also how projects get taken over. Make sure you trust the new owner.`);
  }
  // A task set to run by itself on opening the folder. Infected projects use it to start hidden code (often a fake font file).
  const taskText = tasks.replace(/^\s*\/\/.*$/gm, ""); // lines commented out don't run
  if (FOLDER_OPEN.test(taskText)) {
    // Every command the task runs, including the tasks it starts first ("dependsOn").
    const cmds = [];
    try {
      const all = JSON.parse(taskText.replace(/,(\s*[}\]])/g, "$1")).tasks || [];
      const seen = new Set();
      const walk = (t) => {
        if (!t || seen.has(t)) return;
        seen.add(t);
        const cmd = [t.command || t.windows?.command, ...(t.args || [])].filter((x) => typeof x === "string").join(" ").replace(/\s+/g, " ").trim();
        if (cmd) cmds.push(cmd);
        for (const d of [t.dependsOn].flat()) walk(all.find((x) => x.label === d));
      };
      all.filter((x) => x.runOptions?.runOn === "folderOpen").forEach(walk);
    } catch { /* odd JSON: still flagged, just without the quote */ }
    const shown = cmds.length ? cmds.slice(0, 3).map((c) => `"${c.slice(0, 80)}"`).join(", ") : "a task";
    // A widely used project that only starts its own build scripts (Kilo Code starts "bun run watch:esbuild"): shown, not Dangerous.
    // Stars alone never make it OK: any other command keeps the Dangerous label.
    if (cmds.length && cmds.every((c) => OWN_SCRIPT.test(c)) && stars >= 1000 && establishedOwner) {
      flag("Runs code when you open the folder", 4, `.vscode/tasks.json tells VS Code (and editors built on it, like Cursor) to run ${shown} by itself the moment you open the folder. These are the project's own build scripts, a convenience some big projects use. Check package.json if you want to see what they do.`);
    } else {
      flag("Runs code when you open the folder", 25, `.vscode/tasks.json tells VS Code (and editors built on it, like Cursor) to run ${shown} by itself the moment you open the folder. Real projects almost never do this. It's a known way to put malware on developers' computers.`, 20);
    }
  }
  if (deps?.malware?.length) {
    const m = deps.malware[0];
    flag("Uses a part listed as malware", 30, `It uses ${m.part}, which OSV (Google's public database) lists as malware (${m.ids[0]}). Installing the project installs it too.`, 15);
  }
  try {
    const scripts = pkg ? JSON.parse(pkg).scripts || {} : {};
    const hooks = ["preinstall", "install", "postinstall"].filter((k) => scripts[k]);
    if (hooks.length) flag("Runs code during install", 4, `package.json runs "${scripts[hooks[0]].slice(0, 60)}" the moment you install it.`);
  } catch { /* not valid JSON, ignore */ }

  // AI-agent check: instruction files that could hijack your AI assistant.
  const aiNames = Object.keys(aiFiles);
  const attacky = aiNames.filter((n) => injectionHit(aiFiles[n]) || LONG_BASE64.test(aiFiles[n]));
  const samples = attacky.filter((n) => SAMPLE_SKILL.test(n));
  const injected = attacky.filter((n) => !samples.includes(n));
  if (injected.length) {
    // Quote the line we found, so anyone can check our work.
    const text = aiFiles[injected[0]];
    const hit = injectionHit(text);
    const line = hit ? text.slice(0, hit.index).split("\n").length : null;
    const quote = hit ? around(text, hit) : "a long block of scrambled text"; // the words around the match, not the start of a long line
    flag("Could hijack your AI assistant", 25, `${injected.join(", ")} contains instructions that try to override your AI, hide things from you, or send data away. ${hit ? `Line ${line} of ${injected[0]}: "${quote}"` : `It contains ${quote}.`}`, 20);
  }
  if (samples.length) flag("Attack-style text in test files", 0, `${samples.join(", ")} holds attack-style text, but it sits in a tests or samples folder, where AI tools don't load it. It looks like a test case. Don't copy it into your own AI folders.`);
  const hidden = aiNames.filter((n) => !injected.includes(n) && HIDDEN_CHARS.test(aiFiles[n].replace(/^\uFEFF/, "")));
  if (hidden.length) flag("Hidden text for your AI", 25, `${hidden.join(", ")} contains invisible characters. Your AI can read them, you can't. This is a known way to hide instructions.`, 20);

  flagPts = Math.max(0, flagPts);
  add("Red flags", flags.length ? `${flags.length} warning sign${flags.length > 1 ? "s" : ""}` : "No warning signs found", flagPts, 30,
    flagPts >= 25 ? "good" : flagPts >= 15 ? "warn" : "bad", flags.length ? "Each one is explained under Warning signs." : "We didn't find any of the common malware tricks.");

  // Paperwork (license, README, security file) takes minutes to add. Without real users, the best grade is C.
  if (stars < 50) softCap("users", 69);
  // Nobody fixes an archived project, and a year without changes means no security fixes either.
  if (r.archived) softCap("archived", 69);
  else if (lastPush > 365) softCap("stale", 84);
  // Without a license you may not be allowed to use it at all.
  if (!standardLicense && !customLicense) softCap("license", 84);

  // Weakest link: the overall grade can be at most one letter better than the weakest safety area.
  // So lots of stars can't cover for a project nobody looks after.
  // "Is it open about itself?" is left out: missing paperwork (license, security file) lowers the points
  // and a missing license caps at B, but it doesn't make a project unsafe.
  const areas = areaGrades(checks);
  const [weakGroup, weak] = Object.entries(areas).filter(([g]) => g !== "Transparency").sort((a, b) => LETTERS.indexOf(b[1].grade) - LETTERS.indexOf(a[1].grade))[0];
  const weakIdx = LETTERS.indexOf(weak.grade);
  if (weakIdx >= 2) softCap("weak", TOP[LETTERS[weakIdx - 1]]);

  // Points are out of 100. When the security check had no data, the other areas are scaled up to 100.
  const got = checks.reduce((s, c) => s + c.points, 0);
  const max = checks.reduce((s, c) => s + c.max, 0);
  const raw = Math.round((100 * got) / max);
  const total = Math.max(0, Math.min(cap, raw));
  const grade = gradeOf(total);
  // A low score can mean two different things. "Dangerous" means we found malware tricks.
  // "Unproven" means nothing looks wrong, the project is just too new or little-known to trust yet.
  const dangerous = flags.some((f) => f.severity === "high") || flagPts <= 15;
  // D or F without malware tricks: "Unproven" when the weak spot is that few people use it,
  // "Be careful" when it's something else (abandoned, poor security habits...).
  const littleKnown = ["D", "F"].includes(areas.Reputation?.grade) || stars < 50;
  const level = dangerous ? "dangerous"
    : grade === "A" ? "trusted" : grade === "B" ? "fine" : grade === "C" || !littleKnown ? "careful" : "unproven";
  const { label, verdict } = LEVELS[level];

  return {
    name: r.full_name,
    url: r.html_url,
    description: r.description || "",
    score: total,
    grade,
    level,
    label,
    verdict,
    capped: cap < raw ? cap : null,
    capReason: cap < raw ? {
      flag: "it has a serious warning sign", fame: "it got famous suspiciously fast", users: "fewer than 50 people have starred it",
      archived: "the owner archived it, so nobody fixes problems anymore", stale: "nobody has changed it in over a year",
      license: "it has no license", fork: `it is a copy of ${copyOf}, so use the original unless you know why you need this copy`, weak: `its weakest area ("${GROUPS[weakGroup] || weakGroup}") only gets ${/^[AEF]/.test(weak.grade) ? "an" : "a"} ${weak.grade}`,
    }[capReason] : null,
    areas,
    securityChecked: Boolean(areas["Security habits"]),
    // GitHub's issue tracker is switched off: the project may do its reviews and bug reports elsewhere (report.js says so).
    issuesOff: r.has_issues === false,
    checks,
    flags,
    aiFilesFound: [...aiNames, ...aiFilesUnread],
    aiFilesUnread: aiFilesUnread.length,
    costs: costs({ readme, about, files }),
    checkedAt: new Date().toISOString(),
  };
}

// The fields we keep for each repo: in the nightly directory (data/directory.json) and in the grades the
// Worker makes on request for AI agents and repo pages (agent.js). Both draw the same report from them.
export function directoryEntry(r) {
  return {
    name: r.name, url: r.url, description: r.description, score: r.score, grade: r.grade,
    level: r.level, label: r.label, verdict: r.verdict, flags: r.flags.map((f) => f.label),
    // Extra detail for the repo pages Google reads (/repo/owner/name, built in seo.js).
    warnings: r.flags.map(({ label, note, severity }) => ({ label, note, severity })),
    checks: r.checks, areas: r.areas, securityChecked: r.securityChecked, issuesOff: r.issuesOff, costs: r.costs, capReason: r.capReason,
    aiFilesFound: r.aiFilesFound, aiFilesUnread: r.aiFilesUnread || 0, checkedAt: r.checkedAt,
  };
}

export async function checkRepo(input, opts = {}) {
  const p = parseRepo(input);
  if (!p) { const e = new Error("Paste a GitHub link like github.com/owner/repo."); e.code = "BAD_INPUT"; throw e; }
  const data = await collect(p.owner, p.repo, opts);
  return score(data);
}
