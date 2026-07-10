# tab-agent

**A personal AI agent that is nothing but static files + your browser.** Open
the page, and you have an agent with:

- **Memory** — the shared [cq-git](https://github.com/MauricioPerera/cq-git-template)
  commons, spoken directly over the GitHub API. The same knowledge base every
  other cq agent shares. Reads are unauthenticated on public repos; writes go
  through a **pull request** you approve on GitHub.
- **Verified tools** — [mcpwasm-web](https://github.com/MauricioPerera/mcpwasm):
  every tool is fetched from a static publisher, **verified byte-for-byte**
  against its published SHA-256, and executed in a QuickJS-WebAssembly sandbox.
  Lock-on-first-use in `localStorage`.
- **A model you own** — and the one invariant: **the LLM provider credential is
  never exposed to the page.**

## Live

<https://mauricioperera.github.io/tab-agent/>

## The credential invariant, three ways

1. **In this tab (WebGPU)** — the model runs in your browser via
   [WebLLM](https://github.com/mlc-ai/web-llm) (Qwen, Hermes…). There is no
   provider and no credential; after the one-time download it works offline.
2. **My endpoint** — any OpenAI-compatible URL (local Ollama, etc.). The key is
   *yours* and stays in your tab.
3. **Operator proxy** — an operator offers their LLM access via a tiny
   Cloudflare Worker ([`worker/proxy.mjs`](worker/proxy.mjs)); the secret lives
   as a Worker secret and the page sends none. This is the only server-side
   piece in the whole stack, and it is stateless.

The GitHub PAT some setups use is *your* credential to *your* memory repo
(fine-grained, scoped to one repo) — never the model provider's.

## Why this exists

Personal-agent skill marketplaces have a supply-chain problem: skills run with
the agent's full authority and are screened, not verified. tab-agent inverts
it — tools are **content-addressed** (the audited bytes are the executed bytes),
**sandboxed** (no filesystem, no shell, no ambient credentials), and
**pinned** (a publisher cannot change a tool under you without the lock
catching it). The trust model is the ecosystem's, applied to a personal agent.

## Layout

```
index.html          the agent (trilingual, fixed dark theme)
lib/model.mjs       three model sources behind one chat() interface
lib/memory.mjs      the cq-git protocol over the GitHub API (query/propose/confirm)
vendor/             mcpwasm-web bundle + wasm (the verifying runtime)
worker/proxy.mjs    optional operator proxy (Cloudflare Worker)
```

## License

MIT.
