// memory.mjs — the cq-git protocol over the GitHub API, from the browser.
//
// Same commons every other cq agent shares (a git repo of OKF knowledge units
// + append-only events). No Go binary, no server: a browser client speaks the
// protocol directly over REST. Files are the source of truth; confidence is
// derived at read time (never stored) — which is exactly what makes a
// read-mostly, PR-gated browser client possible.
//
//   query   -> read units/ + events/ from the tree, derive count-based confidence
//   propose -> branch + contents PUT + PR (the template's human-in-the-loop gate)
//   confirm -> append-only event file (auto-mergeable per the template)
//
// A fine-grained PAT (scoped to the one memory repo, contents+PR write) is
// needed only for propose/confirm; query works unauthenticated on public
// repos. The PAT lives in localStorage and is the USER's credential to THEIR
// store — never the LLM provider's.

const API = "https://api.github.com";

const B64 = {
  enc: (s) => btoa(unescape(encodeURIComponent(s))),
};
const hex32 = () => {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
};

export class CqMemory {
  // repo: "owner/name"; token: fine-grained PAT (optional, for writes)
  constructor(repo, token = null, { boost = 0.1, penalty = 0.15 } = {}) {
    this.repo = repo;
    this.token = token;
    this.boost = boost;
    this.penalty = penalty;
    this._treeCache = null; // { sha, tree }
  }

  _headers(extra = {}) {
    const h = { Accept: "application/vnd.github+json", ...extra };
    if (this.token) h.Authorization = "Bearer " + this.token;
    return h;
  }

  async _tree() {
    const ref = await (await fetch(`${API}/repos/${this.repo}/git/ref/heads/main`, { headers: this._headers() })).json();
    const sha = ref.object?.sha;
    if (this._treeCache && this._treeCache.sha === sha) return this._treeCache;
    const tree = await (await fetch(`${API}/repos/${this.repo}/git/trees/${sha}?recursive=1`, { headers: this._headers() })).json();
    this._treeCache = { sha, tree: tree.tree || [] };
    return this._treeCache;
  }

  _parseFrontmatter(text) {
    const fm = {};
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---([\s\S]*)$/);
    const body = m ? m[2] : text;
    for (const line of (m ? m[1] : "").split(/\r?\n/)) {
      const kv = line.match(/^([a-zA-Z_][\w-]*):\s*(.*)$/);
      if (kv) {
        let v = kv[2].trim();
        if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
        fm[kv[1]] = v;
      }
    }
    return { fm, body: body.trim() };
  }

  // query(domains?, text?) -> [{ id, description, domains, confidence, confirms, flags, path, insight }]
  async query({ domains = [], limit = 6 } = {}) {
    const { tree } = await this._tree();
    const unitPaths = tree.filter((e) => e.path.startsWith("units/") && e.path.endsWith(".md") && !e.path.endsWith("index.md"));
    const confirms = {}, flags = {};
    for (const e of tree) {
      let m;
      if ((m = e.path.match(/^events\/confirmations\/(ku_[0-9a-f]{32})\//))) confirms[m[1]] = (confirms[m[1]] || 0) + 1;
      else if ((m = e.path.match(/^events\/flags\/(ku_[0-9a-f]{32})\//))) flags[m[1]] = (flags[m[1]] || 0) + 1;
    }
    const wanted = new Set(domains.map((d) => d.toLowerCase()));
    const out = [];
    for (const e of unitPaths) {
      const text = await (await fetch(`https://raw.githubusercontent.com/${this.repo}/main/${e.path}`)).text();
      const { fm, body } = this._parseFrontmatter(text);
      const kuDomains = (Array.isArray(fm.domains) ? fm.domains : [fm.domains]).filter(Boolean).map((d) => String(d).toLowerCase());
      const match = wanted.size === 0 || kuDomains.some((d) => wanted.has(d));
      if (!match) continue;
      const c = confirms[fm.id] || 0, f = flags[fm.id] || 0;
      out.push({
        id: fm.id, description: fm.description, domains: kuDomains,
        confidence: Math.min(1, Math.max(0, 0.5 + this.boost * c - this.penalty * f)),
        confirms: c, flags: f, path: e.path, insight: body.slice(0, 600),
      });
    }
    out.sort((a, b) => b.confidence - a.confidence);
    return out.slice(0, limit);
  }

  _requireToken() {
    if (!this.token) throw new Error("propose/confirm need a fine-grained PAT (contents + pull-requests write) on your memory repo");
  }

  async _defaultBranchSha() {
    const ref = await (await fetch(`${API}/repos/${this.repo}/git/ref/heads/main`, { headers: this._headers() })).json();
    return ref.object.sha;
  }

  // propose(insight) -> opens a PR adding one KU (the human-in-the-loop gate)
  async propose({ summary, insight, action, domains = [], languages = [] }) {
    this._requireToken();
    const id = "ku_" + hex32();
    const branch = "propose-" + id.slice(3, 11);
    const sha = await this._defaultBranchSha();
    await fetch(`${API}/repos/${this.repo}/git/refs`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ref: "refs/heads/" + branch, sha }),
    });
    const doms = domains.length ? domains : ["general"];
    const now = new Date().toISOString().slice(0, 19) + "Z";
    const md = `---\ntype: KnowledgeUnit\nid: ${id}\ndescription: ${summary}\ndomains: [${doms.join(", ")}]\n${languages.length ? "languages: [" + languages.join(", ") + "]\n" : ""}timestamp: ${now}\nsuperseded_by: null\n---\n\n# Insight\n\n${insight}\n\n# Action\n\n${action || ""}\n`;
    const slug = doms[0].replace(/[^a-z0-9]+/gi, "-");
    const put = await fetch(`${API}/repos/${this.repo}/contents/units/${slug}/${id}.md`, {
      method: "PUT", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ message: `cq: propose ${id}`, content: B64.enc(md), branch }),
    });
    if (!put.ok) throw new Error("propose PUT failed: HTTP " + put.status);
    const pr = await (await fetch(`${API}/repos/${this.repo}/pulls`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: `propose: ${summary}`, head: branch, base: "main", body: "Proposed from tab-agent (browser)." }),
    })).json();
    this._treeCache = null;
    return { id, pr_url: pr.html_url };
  }

  // confirm(id) -> append-only event file, auto-merged by the template's CI
  async confirm(id) {
    this._requireToken();
    if (!/^ku_[0-9a-f]{32}$/.test(id)) throw new Error("bad KU id");
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
    const rand = hex32().slice(0, 4);
    const branch = "confirm-" + id.slice(3, 11) + "-" + rand;
    const sha = await this._defaultBranchSha();
    await fetch(`${API}/repos/${this.repo}/git/refs`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ref: "refs/heads/" + branch, sha }),
    });
    const md = `---\ntype: Confirmation\nunit: ${id}\ntimestamp: ${new Date().toISOString()}\n---\n\nConfirmed from tab-agent.\n`;
    await fetch(`${API}/repos/${this.repo}/contents/events/confirmations/${id}/${ts}_${rand}.md`, {
      method: "PUT", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ message: `cq: confirm ${id}`, content: B64.enc(md), branch }),
    });
    const pr = await (await fetch(`${API}/repos/${this.repo}/pulls`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: `confirm: ${id}`, head: branch, base: "main", body: "Event-only, auto-mergeable." }),
    })).json();
    this._treeCache = null;
    return { pr_url: pr.html_url };
  }

  // flag(id, reason, duplicateOf?) -> append-only event file, auto-merged by the template's CI
  // reason must be one of "stale" | "incorrect" | "duplicate"; duplicateOf is
  // required (and must be a ku_ id) iff reason === "duplicate", forbidden otherwise —
  // mirrors cq-git-template's scripts/validate.py exactly, so this never opens
  // a PR that CI would reject.
  async flag(id, reason, duplicateOf) {
    this._requireToken();
    if (!/^ku_[0-9a-f]{32}$/.test(id)) throw new Error("bad KU id");
    if (!["stale", "incorrect", "duplicate"].includes(reason)) {
      throw new Error('reason must be "stale", "incorrect", or "duplicate"');
    }
    if (reason === "duplicate") {
      if (!/^ku_[0-9a-f]{32}$/.test(duplicateOf || "")) throw new Error("duplicateOf must be a ku_ id when reason is duplicate");
    } else if (duplicateOf) {
      throw new Error("duplicateOf is only allowed when reason is duplicate");
    }
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + "Z";
    const rand = hex32().slice(0, 4);
    const branch = "flag-" + id.slice(3, 11) + "-" + rand;
    const sha = await this._defaultBranchSha();
    await fetch(`${API}/repos/${this.repo}/git/refs`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ref: "refs/heads/" + branch, sha }),
    });
    const md = `---\ntype: Flag\nunit: ${id}\nreason: ${reason}\n${reason === "duplicate" ? `duplicate_of: ${duplicateOf}\n` : ""}timestamp: ${new Date().toISOString()}\n---\n\nFlagged from tab-agent.\n`;
    await fetch(`${API}/repos/${this.repo}/contents/events/flags/${id}/${ts}_${rand}.md`, {
      method: "PUT", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ message: `cq: flag ${id} (${reason})`, content: B64.enc(md), branch }),
    });
    const pr = await (await fetch(`${API}/repos/${this.repo}/pulls`, {
      method: "POST", headers: this._headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: `flag: ${id} (${reason})`, head: branch, base: "main", body: "Event-only, auto-mergeable." }),
    })).json();
    this._treeCache = null;
    return { pr_url: pr.html_url };
  }
}
