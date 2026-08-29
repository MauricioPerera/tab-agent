// model.mjs — three model sources behind one chat() interface. The invariant:
// the LLM PROVIDER's credential is never exposed to the page.
//   - "webllm": model runs IN the tab via WebGPU. No provider, no credential.
//   - "endpoint": any OpenAI-compatible URL. The key is the USER's, in their tab.
//   - "proxy": an operator's Worker holds the secret; the page sends none.
//
// All three expose the same async chat(messages, tools) -> assistant message
// ({ content, tool_calls? }). Small local models use a JSON-in-prose tool
// protocol (more reliable than native function-calling at 1-3B); hosted
// endpoints use native OpenAI tools.

// ---- hosted: OpenAI-compatible endpoint or operator proxy --------------------
export function makeHostedChat({ endpoint, model, apiKey }) {
  const url = endpoint.replace(/\/$/, "") + "/chat/completions";
  return async function chat(messages, tools) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = "Bearer " + apiKey; // omitted for proxy
    const res = await fetch(url, {
      method: "POST", headers,
      body: JSON.stringify({ model, messages, tools, tool_choice: tools?.length ? "auto" : undefined }),
    });
    if (!res.ok) throw new Error("model HTTP " + res.status + ": " + (await res.text()).slice(0, 200));
    return (await res.json()).choices[0].message;
  };
}

// ---- in-tab: WebLLM (WebGPU) with a JSON-in-prose tool protocol --------------
// Pinned to an exact version, unlike every hash-verified tool/skill/memory
// snapshot elsewhere in this ecosystem: an unpinned `@mlc-ai/web-llm` import
// (no version in the URL) would silently pick up whatever the latest release
// is on every page load, with no notice if it changed. A pinned version at
// least stops that — bump WEBLLM_VERSION deliberately, not by surprise.
// This is NOT the same guarantee as a tool.js SHA-256 check: WebLLM is a
// multi-module ESM package (this import pulls in its own further imports),
// and there's no equivalent of Subresource Integrity for a dynamic import()
// of a whole dependency graph — verifying it the way tool.js is verified
// would mean fetching and hash-checking every module in that graph yourself
// and rewriting their imports to point at your own verified copies. Real,
// but a materially bigger undertaking than this fix; flagging it here rather
// than pretending version-pinning closes the same gap.
const WEBLLM_VERSION = "0.2.84";
export async function makeWebLLMChat({ model, onProgress }) {
  const webllm = await import(`https://esm.run/@mlc-ai/web-llm@${WEBLLM_VERSION}`);
  const engine = await webllm.CreateMLCEngine(model, { initProgressCallback: (p) => onProgress?.(p.text) });

  const toolBlock = (tools) => tools?.length
    ? `\n\nAVAILABLE TOOLS. To call one, reply with ONLY a JSON object {"tool":"<name>","args":{...}} and nothing else:\n` +
      tools.map((t) => `- ${t.function.name}(${Object.keys(t.function.parameters?.properties || {}).join(", ")}): ${t.function.description}`).join("\n")
    : "";

  return async function chat(messages, tools) {
    // Fold the tool catalog into the system prompt; translate tool-role turns
    // into readable user turns the small model can follow.
    const sys = (messages.find((m) => m.role === "system")?.content || "") + toolBlock(tools);
    const conv = [{ role: "system", content: sys }];
    for (const m of messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") conv.push({ role: "user", content: "TOOL RESULT: " + m.content + "\nUse it to continue." });
      else conv.push({ role: m.role, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) });
    }
    const r = await engine.chat.completions.create({ messages: conv, temperature: 0, max_tokens: 400 });
    const text = r.choices[0].message.content || "";
    const jm = text.match(/\{[\s\S]*"tool"[\s\S]*\}/);
    if (jm) {
      try {
        const obj = JSON.parse(jm[0]);
        if (obj.tool) return { content: null, tool_calls: [{ id: "call_" + Math.floor(performance.now()), type: "function", function: { name: obj.tool, arguments: JSON.stringify(obj.args || {}) } }] };
      } catch { /* prosa normal */ }
    }
    return { content: text };
  };
}
