# Architecture

Three pieces, one database. The agent uses the same tools as any outside AI assistant.

    Genie web app (Next.js)  --SSE-->  Express API  --calls-->  Commerce service  -->  Postgres (Neon)
    Claude, Cursor, Inspector --MCP-->  /mcp  ------calls-----^        ^
    Genie agent (inside the API) --MCP over HTTP, with the person's own token--+

## Commerce API (`backend/src/commerce.ts`, `search.ts`, `lifecycle.ts`)
- Postgres tables: users, restaurants, dishes, cart_items, confirmations, orders. Every cart row and order has a `user_id`, and every query filters on it, so one person can never read or change another's cart or order.
- Search filters by cuisine, veg, price, rating, spice and ETA. ETA = prep time + 1.3 x straight-line km / 20 km/h (assumption, documented in the README).
- Order status is a pure function of the order's age on the **database** clock (PLACED, ACCEPTED, PREPARING, OUT_FOR_DELIVERY, DELIVERED). No background job, so it survives restarts and serverless. One simulated minute is 6 real seconds. The first version used the app server's clock and broke when it ran a few seconds behind Neon; the age is now computed in SQL.
- Closed restaurants (`is_open = false`) cannot take orders. The `open_hours` check exists but is off by default (`CHECK_OPEN_HOURS=true`) so that tests at any hour of the day still find open restaurants.
- Restaurant `description` is never selected for tool output. That is where the prompt injections live, so they cannot reach a model at all. A test checks all six injected restaurants.

## Why the confirmation id lives in code
An LLM can be talked into anything, or can simply make a mistake. So `place_order` is only possible with a confirmation id that `preview_order` created, and the id is:
- tied to the user and to a hash of the exact cart (change the cart after the preview and the id is void),
- valid for 5 minutes,
- single use (locked with `FOR UPDATE`, so two parallel calls cannot both win),
- re-checked against diet, allergens and opening status at the moment of ordering.
Totals above ₹2,000 also need `acknowledge_high_value=true`.

## Guardrails, layer by layer
1. **Data layer:** `policy.ts` decides what a diet and an allergy allow. Unsafe dishes are not returned by search or menu, are refused by `add_to_cart`, and are checked again by `preview_order` and `place_order`.
2. **Tool layer:** tools take the user from the bearer token, never from an argument. No tool can change the delivery address.
3. **Agent layer (`genie/guards.ts`):** the model's `place_order` call is intercepted. It runs only if the confirmation id belongs to a preview shown in an earlier turn **and** the person's latest message is a plain yes ("yes", "haan kar do", "yes place it"; "yes but make it two" is not a yes). Above ₹2,000 it needs two separate yes messages. Allergies the person mentions in chat are added to every search, add and preview call, whatever the model passes. These are pure functions over the chat history, with unit tests.

Known limit: when an outside assistant calls `place_order`, the server can prove the cart was previewed but cannot know a human said yes. Genie adds that missing check; outside clients rely on their own confirmation UI.

## The agent (`backend/src/genie/`)
- The client keeps the history and sends it each time, so the server holds no session state. The agent's own tool calls and results come back in the `done` event and are appended.
- Ask or act: the prompt tells Genie to act when the person asks to order or get something (choose the best-rated open match inside their limits, add it, preview it, name one alternative) and to ask exactly one question only when it truly cannot act ("something nice", "make it two" with an empty cart). This is a prompt rule, not code; the code only guarantees that acting can never skip the confirmation.
- Tool results given to the model are shortened to one line per restaurant or dish (`compact.ts`). The screen and the guards still get the full data.
- Models: `LLM_MODELS` is an ordered list across providers. A model that is overloaded, rate limited or silent for 25 seconds hands over to the next, and a failed model rests (for as long as its rate-limit message says, else 2 minutes). Errors that arrive inside the stream are caught too. Tool inputs accept `null` for optional fields because several models send it.

## Evals (`backend/src/evals/`)
Each intent runs in a fresh user. The judge reads the real cart and orders from the server and checks the dishes against the raw dataset with its own rules, never trusting what Genie says. Intents that should end in an order get a second message, "yes". Retries, model errors and daily-limit stops are reported separately from task failures. The numbers and their limits are in the README.

## Things I would do next
- Per-IP rate limits on signup and `/api/eval/token` (the token route is open on purpose, as the contract requires).
- Real address entry and geocoding instead of the city centre.
- A paid or higher-limit LLM tier: the free tiers (about 100 requests a day per model) were the main constraint of this project.
