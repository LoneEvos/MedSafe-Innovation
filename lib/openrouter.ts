// Thin OpenRouter client (OpenAI-compatible chat completions).
// Used by lib/llm.ts (text) and lib/vision.ts (image). Returns the message
// content string, or null on any failure so callers can fall back gracefully.

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
const ATTEMPT_TIMEOUT_MS = 20000;
const TOTAL_TIMEOUT_MS = 40000;
const MAX_ATTEMPTS = 2;
// Reasoning models spend max_tokens on hidden thinking before they answer. Without
// this extra room they return HTTP 200 with null content.
const REASONING_HEADROOM = 2500;

// Model is configurable via env. OpenRouter's free router selects a free model
// compatible with each request, including multimodal label reads.
export const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL ?? "openrouter/free";

// With the free router, first try these free models, which allow reasoning to be
// turned off (~2s replies). OpenRouter falls through each list in order on errors.
// The router itself is the retry: it can land on slow, always-reasoning models.
const FREE_ROUTER = "openrouter/free";
const FREE_TEXT_MODELS = [
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nvidia/nemotron-3.5-lightning:free",
  "google/gemma-4-31b-it:free",
];
const FREE_VISION_MODELS = [
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "google/gemma-4-31b-it:free",
];

// OpenAI-style message content: a plain string, or parts (for vision).
export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      >;
};

export async function openrouterChat(
  messages: ChatMessage[],
  opts?: { maxTokens?: number; temperature?: number; model?: string }
): Promise<string | null> {
  const key = process.env.OPENROUTER_API_KEY ?? process.env.LLM_API_KEY;
  if (!key) {
    console.warn("[openrouter] no API key set");
    return null;
  }

  const model = opts?.model ?? OPENROUTER_MODEL;
  const hasImage = messages.some(
    (m) =>
      Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")
  );

  // Both attempts share one deadline to keep requests bounded.
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const routing =
      model === FREE_ROUTER && attempt === 1
        ? {
            models: hasImage ? FREE_VISION_MODELS : FREE_TEXT_MODELS,
            reasoning: { enabled: false },
          }
        : { model, reasoning: { effort: "low" } };
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          // Optional attribution headers used by OpenRouter for ranking.
          "HTTP-Referer": process.env.OPENROUTER_SITE_URL ?? "https://medsafe.app",
          "X-Title": "MedSafe",
        },
        body: JSON.stringify({
          ...routing,
          temperature: opts?.temperature ?? 0.4,
          max_tokens: (opts?.maxTokens ?? 800) + REASONING_HEADROOM,
          messages,
        }),
        signal: AbortSignal.timeout(Math.min(ATTEMPT_TIMEOUT_MS, remaining)),
      });
      if (!res.ok) {
        console.warn(`[openrouter] attempt ${attempt}: HTTP ${res.status}`);
        // Bad key, no credit, or bad request: retrying cannot help.
        if (res.status < 500 && res.status !== 429 && res.status !== 408) {
          return null;
        }
        continue;
      }
      const data = await res.json();
      const choice = data?.choices?.[0];
      const text = choice?.message?.content;
      // "length" means the reply was cut off mid-answer, so don't show it.
      if (
        typeof text === "string" &&
        text.trim() &&
        choice.finish_reason !== "length"
      ) {
        return text.trim();
      }
      console.warn(
        `[openrouter] attempt ${attempt}: unusable reply from ${data?.model} (finish_reason: ${choice?.finish_reason})`
      );
    } catch (err) {
      console.warn(
        `[openrouter] attempt ${attempt}: ${err instanceof Error ? err.name : "request failed"}`
      );
    }
  }
  return null;
}
