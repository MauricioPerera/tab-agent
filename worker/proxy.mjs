// proxy.mjs — optional Cloudflare Worker: an OPERATOR offers tab-agent with
// their LLM access without ever shipping the credential to the browser.
//
// The secret lives as a Worker secret (LLM_API_KEY); the page sends none.
// Deploy: `wrangler deploy`, set `wrangler secret put LLM_API_KEY`, and set
// UPSTREAM to any OpenAI-compatible base (e.g. Ollama Cloud: https://ollama.com/v1).
//
// This is the ONLY server-side piece in the whole stack, and it is stateless.

const UPSTREAM = "https://ollama.com/v1"; // or OpenRouter, etc.
const ALLOW_ORIGINS = ["https://mauricioperera.github.io"]; // tighten to your page

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOW_ORIGINS.includes(origin) ? origin : ALLOW_ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "content-type",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404, headers: cors });
    }
    // The page authenticates to the Worker (optionally, by origin allowlist
    // above and/or a lightweight token you add); the Worker authenticates to
    // the provider with the SECRET the browser never sees.
    const body = await request.text();
    const upstream = await fetch(UPSTREAM.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.LLM_API_KEY },
      body,
    });
    const out = new Response(upstream.body, { status: upstream.status, headers: { ...cors, "Content-Type": "application/json" } });
    return out;
  },
};
