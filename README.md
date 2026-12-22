# Twiggy Genie

Order food from any MCP-capable AI assistant, or from Genie, Twiggy's own chat.

- `backend/` Commerce API + MCP server (Node, Express, Postgres)
- `web/` Genie chat app (coming)
- `data/` the 120 restaurants, 3,000 dishes and 40 sample intents
- `evals/` eval script (coming)

## Run the backend (Node 20.6+)

    cd backend
    npm install
    cp .env.example .env     # put your Postgres URL (Neon works) in DATABASE_URL
    npm run seed             # creates tables, loads the dataset, safe to repeat
    npm run dev              # http://localhost:4000/health

Tests (server must be running in another terminal): `npm test` for unit tests, `npm run test:api` for API and MCP tests.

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
