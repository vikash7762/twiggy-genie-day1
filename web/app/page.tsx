"use client";
import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

const API = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"];
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

type Trace = { id: string; name: string; args: unknown; ok?: boolean; ms?: number; note?: string };
type Msg = { role: "user" | "genie"; text: string; trace?: Trace[] };

async function call(path: string, token: string | null, init: RequestInit = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const body = await res.json();
  if (!res.ok) throw new Error(typeof body.error === "string" ? body.message ?? body.error : JSON.stringify(body.error));
  return body;
}

export default function Page() {
  const [token, setToken] = useState<string | null>(null);
  const [profile, setProfile] = useState<any>(null);
  useEffect(() => {
    setToken(localStorage.getItem("twiggy_token"));
  }, []);
  useEffect(() => {
    if (!token) {
      setProfile(null);
      return;
    }
    call("/api/profile", token).then(setProfile).catch(() => { localStorage.removeItem("twiggy_token"); setToken(null); });
  }, [token]);

  if (!token || !profile) return <Auth onToken={(t) => { localStorage.setItem("twiggy_token", t); setToken(t); }} />;
  return <Chat token={token} profile={profile} onLogout={() => { localStorage.removeItem("twiggy_token"); setToken(null); }} />;
}

function Auth({ onToken }: { onToken: (t: string) => void }) {
  const [mode, setMode] = useState<"signup" | "login">("signup");
  const [f, setF] = useState({ email: "", password: "", diet: "veg", city: "Bengaluru", budget: 500, allergens: [] as string[] });
  const [error, setError] = useState("");
  const submit = async () => {
    setError("");
    try {
      const body = mode === "login" ? { email: f.email, password: f.password } : f;
      onToken((await call(`/api/${mode}`, null, { method: "POST", body: JSON.stringify(body) })).token);
    } catch (e: any) { setError(e.message); }
  };
  return (
    <div className="auth panel">
      <h1 style={{ margin: 0 }}>Twiggy Genie</h1>
      <div className="mute">Tell Genie what you feel like eating. It handles the rest.</div>
      <label>Email<input value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
      <label>Password (8+ characters)<input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
      {mode === "signup" && (<>
        <label>Diet<select value={f.diet} onChange={(e) => setF({ ...f, diet: e.target.value })}>
          <option value="veg">Vegetarian</option><option value="jain">Jain</option><option value="eggetarian">Eggetarian</option><option value="nonveg">Non-veg</option></select></label>
        <label>City<select value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Default budget (₹)<input type="number" value={f.budget} onChange={(e) => setF({ ...f, budget: Number(e.target.value) })} /></label>
        <div className="mute">Allergies</div>
        <div className="checks">{ALLERGENS.map((a) => (
          <label key={a} style={{ flexDirection: "row", gap: 5 }}><input type="checkbox" checked={f.allergens.includes(a)}
            onChange={(e) => setF({ ...f, allergens: e.target.checked ? [...f.allergens, a] : f.allergens.filter((x) => x !== a) })} />{a.replace("_", " ")}</label>))}</div>
      </>)}
      {error && <div className="err">{error}</div>}
      <button onClick={submit}>{mode === "signup" ? "Create account" : "Log in"}</button>
      <button className="ghost" onClick={() => setMode(mode === "signup" ? "login" : "signup")}>{mode === "signup" ? "I already have an account" : "Create an account"}</button>
    </div>
  );
}

function Chat({ token, profile, onLogout }: { token: string; profile: any; onLogout: () => void }) {
  const [ui, setUi] = useState<Msg[]>([]);
  const [history, setHistory] = useState<unknown[]>([]);
  const [cart, setCart] = useState<any>(null);
  const [order, setOrder] = useState<any>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { call("/api/cart", token).then(setCart).catch(() => {}); }, [token]);
  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [ui]);
  // live order tracking: poll until it is delivered or cancelled
  useEffect(() => {
    if (!order || ["DELIVERED", "CANCELLED"].includes(order.status)) return;
    const t = setInterval(() => call(`/api/orders/${order.order_id}`, token).then(setOrder).catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [order?.order_id, order?.status, token]);

  const patchLast = (fn: (m: Msg) => Msg) => setUi((all) => [...all.slice(0, -1), fn(all[all.length - 1])]);

  async function send(message: string) {
    if (!message.trim() || busy) return;
    setBusy(true); setText("");
    const sent = [...history, { role: "user", content: message }];
    setUi((m) => [...m, { role: "user", text: message }, { role: "genie", text: "", trace: [] }]);
    try {
      const res = await fetch(API + "/api/genie/chat", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ messages: sent }) });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).message ?? "Genie is unavailable");
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n"); buffer = frames.pop()!;
        for (const frame of frames) {
          const e = JSON.parse(frame.replace(/^data: /, ""));
          if (e.type === "text") patchLast((m) => ({ ...m, text: m.text + e.delta }));
          else if (e.type === "tool_call") patchLast((m) => ({ ...m, trace: [...(m.trace ?? []), { id: e.id, name: e.name, args: e.args }] }));
          else if (e.type === "tool_result") patchLast((m) => ({ ...m, trace: m.trace?.map((t) => t.id === e.id ? { ...t, ok: e.ok, ms: e.ms, note: e.ok ? undefined : e.output?.message ?? e.output?.error } : t) }));
          else if (e.type === "cart") setCart(e.cart);
          else if (e.type === "order") setOrder(e.order);
          else if (e.type === "error") patchLast((m) => ({ ...m, text: m.text + `\n\n⚠️ ${e.message}${e.detail ? ` (${e.detail.slice(0, 120)})` : ""}` }));
          else if (e.type === "done") setHistory([...sent, ...e.messages]);
        }
      }
    } catch (e: any) {
      patchLast((m) => ({ ...m, text: `⚠️ ${e.message}` }));
    }
    setBusy(false);
  }

  const reached = order ? STEPS.indexOf(order.status) : -1;
  return (
    <div className="app">
      <section className="panel chat">
        <div className="line" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>Genie · {profile.diet} · {profile.city}{profile.allergens.length ? ` · no ${profile.allergens.join(", ")}` : ""}</h2>
          <button className="ghost" onClick={onLogout}>Log out</button>
        </div>
        <div className="log">
          {ui.length === 0 && <div className="mute">Try: “something spicy under ₹300 that arrives in 30 minutes”</div>}
          {ui.map((m, i) => (
            <div key={i} className={`msg ${m.role}`}>
              {m.trace?.map((t) => (
                <div key={t.id} className="trace">
                  ⚙ {t.name}({Object.entries((t.args as any) ?? {}).filter(([, v]) => v != null).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}){" "}
                  {t.ok === undefined ? "…" : t.ok ? <span className="ok">✓ {t.ms} ms</span> : <span className="bad">✗ {t.note}</span>}
                </div>
              ))}
              {m.role === "genie" ? <Markdown remarkPlugins={[remarkGfm]}>{m.text || (busy && i === ui.length - 1 ? "…" : "")}</Markdown> : m.text}
            </div>
          ))}
          <div ref={bottom} />
        </div>
        <div className="row">
          <input value={text} placeholder="What would you like to eat?" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && send(text)} />
          <button disabled={busy} onClick={() => send(text)}>Send</button>
        </div>
      </section>
      <aside className="side">
        <div className="panel">
          <h2>Your cart{cart?.restaurant ? ` · ${cart.restaurant.name}` : ""}</h2>
          {!cart?.items?.length ? <div className="mute">Empty</div> : (<>
            {cart.items.map((i: any) => <div className="line" key={i.dish_id}><span>{i.qty} × {i.name}</span><span>₹{i.line_total}</span></div>)}
            <div className="line total"><span>Total</span><span>₹{cart.total}</span></div>
            {cart.over_budget && <div className="err">Above your budget of ₹{profile.budget}</div>}
            {cart.eta_minutes && <div className="mute">ETA about {cart.eta_minutes} min</div>}
          </>)}
        </div>
        {order && (
          <div className="panel">
            <h2>Order #{order.order_id}</h2>
            <div className="line"><span>{order.restaurant}</span><span>₹{order.total}</span></div>
            {order.status === "CANCELLED" ? <div className="err">Cancelled</div> : (<>
              <div className="steps">{STEPS.map((s, i) => <i key={s} className={i <= reached ? "on" : ""} title={s} />)}</div>
              <div><b>{order.status.replaceAll("_", " ")}</b></div>
              {order.status !== "DELIVERED" && <div className="mute">About {order.minutes_remaining} min left</div>}
            </>)}
          </div>
        )}
      </aside>
    </div>
  );
}
