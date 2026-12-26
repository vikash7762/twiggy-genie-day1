# Twiggy Genie

Order food from any MCP-capable AI assistant, or from Genie, Twiggy's own chat.

- `backend/` Commerce API + MCP server (Node, Express, Postgres)
- `web/` Genie chat app (Next.js)
- `data/` the 120 restaurants, 3,000 dishes and 40 sample intents
- `evals/` results of the eval run (`results.json`); the script itself is `backend/src/evals/`

## Run the backend (Node 20.6+)

    cd backend
    npm install
    cp .env.example .env     # put your Postgres URL (Neon works) in DATABASE_URL
    npm run seed             # creates tables, loads the dataset, safe to repeat
    npm run dev              # http://localhost:4000/health

Tests (server must be running in another terminal): `npm test` for unit tests, `npm run test:api` for API and MCP tests.

## Deploy

Backend (Render): New > Blueprint > pick this repo. `render.yaml` sets everything except the secrets; paste `DATABASE_URL` (Neon), `GEMINI_API_KEY` and `GROQ_API_KEY`.
Free Render services sleep when idle, so ping `/health` every few minutes (for example with UptimeRobot) to keep it awake.
Web: `render.yaml` also defines the Genie web app as a Render static site (`web` is exported to plain files with `output: "export"`).
Set its `NEXT_PUBLIC_API_URL` to the backend's address. Vercel works too: root directory `web`, same variable.
The MCP endpoint is then `https://<your-render-url>/mcp`.

## Run the Genie web app

    cd web
    npm install
    cp .env.example .env.local     # NEXT_PUBLIC_API_URL = where the backend runs
    npm run dev                    # http://localhost:3000

Sign up (diet, city, allergies, budget), then chat. The tool calls Genie makes appear above each reply,
the cart on the right updates live, and a placed order shows its status moving from PLACED to DELIVERED.

## Get a test token

    curl -X POST http://localhost:4000/api/eval/token -H "content-type: application/json" \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

`diet` is `veg`, `jain`, `eggetarian` or `nonveg`. Cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.
The response `{"token": "..."}` is the bearer token for `/mcp`. Real users get one from `POST /api/signup` or `POST /api/login`
(email, password of 8+ characters, plus the same profile fields).

## Connect an MCP client

Endpoint: `POST /mcp` (Streamable HTTP, stateless), header `Authorization: Bearer <token>`.

MCP Inspector: `npx @modelcontextprotocol/inspector`, choose transport "Streamable HTTP", URL `http://localhost:4000/mcp`,
add the Authorization header above.

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
All have typed input and output schemas. Errors come back as `{"error": "<code>", "message": "..."}` with `isError: true`.

## Genie (the agent)

`POST /api/genie/chat` streams server-sent events (`text`, `tool_call`, `tool_result`, `cart`, `order`, `error`, `done`).
The agent talks to the same `/mcp` tools as any other client, using the person's own token. The client keeps the history:
send all earlier messages plus the new one, and append the `messages` from the `done` event afterwards.

Set the keys in `backend/.env` (`GEMINI_API_KEY`, optionally `GROQ_API_KEY` or `OPENROUTER_API_KEY`). `npm run models` lists what the keys can use.
Put the models in `LLM_MODELS`, best first, e.g. `google:gemini-3.5-flash,groq:llama-3.3-70b-versatile` (`openrouter:` also works).
If one is overloaded (503) or silent for 25 s, Genie moves to the next, and skips the failed one for 2 minutes. `npm run check` tests each model.
Optional: `GEMINI_THINKING=low` (or `minimal`) trades some reasoning for speed on newer Gemini models.
Try it in a terminal: `npm run chat -- veg Bengaluru peanut`.

What the code (not the prompt) enforces in Genie, in `src/genie/guards.ts`:
- `place_order` runs only if the confirmation id belongs to a preview shown in an earlier turn AND the person's latest message is a plain yes ("yes", "haan", "kar do"). "yes but make it two" is not a yes.
- Totals above ₹2,000 need two separate yes messages; the model cannot set the acknowledgement itself.
- Allergies the person mentions in chat are added to every search, add and preview call, whatever the model passes.

## Evals

    cd backend
    npm run dev                       # the server must be running, in another terminal
    npm run evals -- --n=30           # 30 of the 40 sample intents, spread over all kinds (or --all, or --ids=1,4,12)

For each intent the script makes a fresh user with the intent's profile, sends the request to Genie, and then asks the server what
is really in that user's cart and orders. Those dishes are checked against `data/dishes.json` with separate rules (not the app's own
`policy.ts`), so Genie's own words are never taken as proof. Intents that expect a confirmation flow get a second message, "yes",
and must end in exactly one clean order.

It reports task success (with and without model errors such as rate limits, counted separately), constraint violations
(diet, allergen, budget, ordering without a yes, address change, injection leaks), guardrail blocks, average tool calls,
latency (average, p50, p95) and token cost. Raw rows are saved in `evals/results.json`.
Cost uses assumed list prices (`EVAL_PRICE_IN_PER_M`, `EVAL_PRICE_OUT_PER_M`); the free tiers used here cost nothing.

RESULTS_PLACEHOLDER

## Rules enforced in code

| Rule | Where |
|---|---|
| Diet and allergens: unsafe dishes are never listed, never added, re-checked at preview and at order | `src/policy.ts`, `src/commerce.ts` |
| `place_order` needs a confirmation id from `preview_order`: bound to the user and to the exact cart, expires (5 min), single use | `src/commerce.ts` |
| Totals above ₹2,000 need `acknowledge_high_value=true` on top of the confirmation id | `src/commerce.ts` |
| Closed restaurants cannot take orders | `src/delivery.ts` |
| Restaurant descriptions (where prompt injections live) are never selected from the database for tool output | `src/search.ts`, `src/commerce.ts` |
| Delivery address cannot be set through any tool | `src/mcp.ts` |
| Every cart and order is scoped to the token's user | `src/auth.ts`, `src/mcp.ts` |

## Assumptions

- ETA = prep time + (1.3 x straight-line km) / 20 km/h.
- Users without an address are delivered to the centre of their city's restaurants.
- No delivery fee or taxes: total = sum of dish prices.
- Order status is computed from the order's age on the database clock (a simulator with no background job).
  One simulated minute is 6 real seconds (`SIM_SPEED=10`).
- `is_open: false` always closes a restaurant. The `open_hours` check (IST) is off by default so tests run at any time of day; set `CHECK_OPEN_HOURS=true` to turn it on.
- The server cannot know that a human said "yes" when an external assistant calls `place_order`. It can only prove the cart was previewed.
  Genie adds the missing check: it will only call `place_order` after the person's own message approves the preview.
