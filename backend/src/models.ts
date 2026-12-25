// Lists the models your API keys can use: npm run models
async function list(title: string, url: string, key: string | undefined, pick: (m: any) => string | undefined) {
  if (!key) return console.log(`\n${title}: no key in .env, skipped`);
  const res = await fetch(url, { headers: { authorization: `Bearer ${key}`, "x-goog-api-key": key } });
  const body: any = await res.json();
  if (!res.ok) return console.log(`\n${title}: ${body?.error?.message ?? `HTTP ${res.status}`}`);
  console.log(`\n${title}`);
  for (const m of body.models ?? body.data ?? []) {
    const name = pick(m);
    if (name) console.log(`  ${name}`);
  }
}
await list("google (use as google:NAME)", "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", process.env.GEMINI_API_KEY,
  (m) => (m.supportedGenerationMethods?.includes("generateContent") && /flash|pro/.test(m.name) && !/tts|image|omni|lyria|robotics|transcribe/.test(m.name) ? m.name.replace("models/", "") : undefined));
await list("groq (use as groq:NAME)", "https://api.groq.com/openai/v1/models", process.env.GROQ_API_KEY,
  (m) => (/whisper|tts|guard|playai|orpheus/.test(m.id) ? undefined : m.id));
