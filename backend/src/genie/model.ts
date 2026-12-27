import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { extractReasoningMiddleware, wrapLanguageModel, type LanguageModel } from "ai";

const ATTEMPT_SECONDS = 25; // a model that has not started answering by then counts as down

function attempt<T>(run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer after ${ATTEMPT_SECONDS}s`)), ATTEMPT_SECONDS * 1000)));
  return Promise.race([run(), late]).finally(() => clearTimeout(timer));
}

const COOL_OFF_MS = 120_000;
const down = new WeakMap<object, { until: number; why: string }>(); // a model that just failed is skipped for a while

/** Reads the first real chunks of a stream. Some providers report a failure as an error chunk instead of rejecting the call. */
async function failFastOnError(res: any) {
  const reader = res.stream.getReader();
  const buffered: any[] = [];
  for (let i = 0; i < 4; i++) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.type === "error") throw value.error instanceof Error ? value.error : new Error(String(value.error?.message ?? value.error));
    buffered.push(value);
    if (!["stream-start", "response-metadata", "raw"].includes(value?.type)) break; // real content has started
  }
  const stream = new ReadableStream({
    start(controller) {
      buffered.forEach((c) => controller.enqueue(c));
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { ...res, stream };
}

const MAX_WAIT_MS = 15_000; // a rate limit that clears within this is waited out instead of failing

/** How long to leave a failed model alone. A rate limit says when to come back ("try again in 8.4s"); other errors get 2 minutes. */
function coolOff(message: string): number {
  const m = message.match(/try again in (?:(\d+)m)?\s*([\d.]+)s/i);
  if (m) return Math.ceil((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000) + 500;
  return /rate limit|quota|429/i.test(message) ? 20_000 : COOL_OFF_MS;
}

/** Tries the models in order. A model that is overloaded, rate limited or silent hands over to the next one;
 *  when every model is resting and the shortest rest is brief, waits for it and tries again. */
export function withFallback(models: LanguageModel[]): LanguageModel {
  if (models.length < 2) return models[0];
  const all = models as any[];
  return wrapLanguageModel({
    model: all[0],
    middleware: {
      wrapStream: async ({ doStream, params }: any) => {
        const failures: string[] = [];
        const tries = all.map((m, i) => ({ m, n: i + 1, run: i === 0 ? () => doStream() : () => m.doStream(params) }));
        const label = (t: { m: any; n: number }) => `${t.m.provider ?? "model"}/${t.m.modelId ?? t.n}`;
        for (let round = 0; round < 3; round++) {
          const ready = tries.filter((t) => (down.get(t.m)?.until ?? 0) <= Date.now());
          if (!ready.length) {
            const rest = Math.min(...tries.map((t) => down.get(t.m)!.until)) - Date.now();
            if (rest > MAX_WAIT_MS) break;
            await new Promise((r) => setTimeout(r, Math.max(rest, 0) + 100));
            continue;
          }
          for (const [i, t] of ready.entries()) {
            try {
              return await attempt(async () => failFastOnError(await t.run()));
            } catch (e: any) {
              const why = String(e?.message ?? e).slice(0, 260);
              failures.push(`${label(t)}: ${why}`);
              down.set(t.m, { until: Date.now() + coolOff(why), why });
              console.warn(`Model ${t.n} of ${tries.length} failed (${why.slice(0, 100)})${i + 1 < ready.length ? ", trying the next one" : ""}`);
            }
          }
        }
        for (const t of tries) if (!failures.some((f) => f.startsWith(label(t)))) failures.push(`${label(t)} (resting): ${down.get(t.m)?.why ?? "unknown"}`);
        throw new Error(failures.join(" | "));
      },
    },
  } as any);
}

export type ModelSpec = { provider: string; name: string };

/** "google:gemini-3.5-flash,groq:llama-3.3-70b-versatile" -> specs. No prefix means google. */
export function parseModelSpecs(list: string): ModelSpec[] {
  return list.split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf(":");
    return i < 0 ? { provider: "google", name: s } : { provider: s.slice(0, i), name: s.slice(i + 1) };
  });
}

const PROVIDER_KEYS: Record<string, string> = { google: "GEMINI_API_KEY", groq: "GROQ_API_KEY", openrouter: "OPENROUTER_API_KEY" };

function make({ provider, name }: ModelSpec): LanguageModel {
  const apiKey = process.env[PROVIDER_KEYS[provider]];
  if (!apiKey) throw new Error(`${PROVIDER_KEYS[provider] ?? provider} is missing in .env`);
  if (provider === "google") return createGoogleGenerativeAI({ apiKey })(name);
  if (provider === "groq") return createGroq({ apiKey })(name);
  if (provider === "openrouter")
    return createOpenAICompatible({ name: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKey }).chatModel(name);
  throw new Error(`Unknown provider "${provider}". Use google:, groq: or openrouter:`);
}

/** Models from LLM_MODELS (or the older GEMINI_MODEL), best first. Entries whose key is missing are skipped with a warning. */
export function configuredModels(): { label: string; model: LanguageModel }[] {
  const specs = parseModelSpecs(process.env.LLM_MODELS ?? process.env.GEMINI_MODEL ?? "google:gemini-3.5-flash");
  const ready: { label: string; model: LanguageModel }[] = [];
  for (const spec of specs) {
    try {
      ready.push({ label: `${spec.provider}:${spec.name}`, model: make(spec) });
    } catch (e: any) {
      console.warn(`Skipping ${spec.provider}:${spec.name} - ${e.message}`);
    }
  }
  if (!ready.length) throw new Error("No usable model. Set LLM_MODELS and the matching API key in .env");
  return ready;
}

/** Some models write their thinking inside <think> tags in the answer. Move it out so people never see it. */
export function withoutThinking(model: LanguageModel): LanguageModel {
  return wrapLanguageModel({ model: model as any, middleware: extractReasoningMiddleware({ tagName: "think" }) as any });
}

let built: LanguageModel | undefined;
export function buildModel(): LanguageModel {
  built ??= withoutThinking(withFallback(configuredModels().map((m) => m.model)));
  return built;
}
