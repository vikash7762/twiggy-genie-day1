# Twiggy Genie

Order food from any MCP-capable AI assistant, or from Genie, Twiggy's
own chat.

-   Genie web app:
    [https://twiggy-genie-0hov.onrender.com](https://twiggy-genie-0hov.onrender.com/)
-   API:
    [https://twiggy-api-vv2c.onrender.com](https://twiggy-api-vv2c.onrender.com/)
    (health check at `/health`)
-   MCP server (Streamable HTTP):
    <https://twiggy-api-vv2c.onrender.com/mcp>

The API is on Render's free plan and is pinged every 5 minutes so it
stays awake. The first request after a long quiet spell can still take a
while. Design notes and the reasons behind the main choices are in
[ARCHITECTURE.md](https://github.com/vikash7762/twiggy-genie-day1/blob/main/ARCHITECTURE.md).

## Repo map

-   `backend/` Commerce API, MCP server and the Genie agent (Node,
    Express, Postgres)
-   `web/` Genie chat app (Next.js, exported as static files)
-   `data/` the 120 restaurants, 3,000 dishes and 40 sample intents;
    `evals/` eval results

## Try the MCP server

Get a test token (a fresh user with the profile you send). `diet` is
`veg`, `jain`, `eggetarian` or `nonveg`; cities are Bengaluru, Mumbai,
Delhi, Hyderabad, Chennai, Pune.

``` bash
curl -X POST https://twiggy-api-vv2c.onrender.com/api/eval/token -H "content-type: application/json" \\
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

The `token` in the answer is the bearer token for `/mcp` (header
`Authorization: Bearer <token>`). Real users get one from
`POST /api/signup` or `POST /api/login` (email, a password of 8+
characters, plus the same profile fields).

With the official MCP Inspector (command line):

``` bash
npx @modelcontextprotocol/inspector --cli https://twiggy-api-vv2c.onrender.com/mcp --transport http \\
  --header "Authorization: Bearer <token>" --method tools/list
```

Or in the Inspector UI: transport "Streamable HTTP", the URL above, and
the Authorization header.

Tools (typed input and output schemas on all of them):

  --------------------------------------------------------------------------------------
  **Tool**               **What it does**
  ---------------------- ---------------------------------------------------------------
  `search_restaurants`   open restaurants in the person's city with matching dishes;
                         filters for dish or restaurant name, cuisine, veg, price,
                         rating, spice and ETA; each dish has its own ETA

  `get_menu`             one restaurant's menu, already filtered to what this person may
                         eat

  `add_to_cart`          add a dish, or `mode: "set"` to change a quantity (0 removes
                         it); one restaurant per cart

  `view_cart`            cart and total

  `preview_order`        checks the cart and returns a `confirmation_id` (5 minutes,
                         single use)

  `place_order`          needs that `confirmation_id`; above ₹2,000 it also needs
                         `acknowledge_high_value`

  `track_order`          status, ETA and history (latest order if no id)

  `cancel_order`         possible until the order reaches PREPARING
  --------------------------------------------------------------------------------------

Errors come back as `{"error": "<code>", "message": "..."}` with
`isError: true`.

## Rules enforced in code

  ----------------------------------------------------------------------------------
  **Rule**                                                **Where**
  ------------------------------------------------------- --------------------------
  Diet and allergens: unsafe dishes are never listed,     `backend/src/policy.ts`,
  never added, and are checked again at preview and at    `commerce.ts`
  order                                                   

  `place_order` needs a confirmation id from              `commerce.ts`
  `preview_order`: tied to the user and the exact cart,   
  expires after 5 minutes, single use                     

  Totals above ₹2,000 need a second acknowledgement       `commerce.ts`,
                                                          `genie/guards.ts`

  Closed restaurants cannot take orders                   `delivery.ts`

  Restaurant descriptions (where the prompt injections    `search.ts`, `commerce.ts`
  are) are never put in tool output                       

  No tool can change the delivery address                 `mcp.ts`

  Every cart and order belongs to the user of the token   `auth.ts`, `mcp.ts`

  Genie: `place_order` only after a shown preview and a   `genie/guards.ts`
  plain "yes" from the person; allergies said in chat are 
  added to every call                                     
  ----------------------------------------------------------------------------------

## Genie, the agent

`POST /api/genie/chat` streams server-sent events. The agent uses the
same `/mcp` tools as any other client, with the person's own token. It
acts when asked to order (chooses the best-rated open match inside the
person's limits, adds it, previews it) and asks one question only when
it cannot act. The web app shows the tool calls above each reply, a live
cart, and the order status moving from PLACED to DELIVERED.

Models are set in `LLM_MODELS` (best first, for example
`groq:openai/gpt-oss-120b,google:gemini-3.5-flash`). A model that is
overloaded, rate limited or silent for 25 seconds hands over to the
next. `npm run models` lists what your keys can use, `npm run check`
tests each model, `npm run chat` talks to Genie in a terminal.

## Evals

``` bash
cd backend && npm run dev                 # server running in another terminal
npm run evals -- --n=30                   # 30 of the 40 sample intents, spread over all kinds (or --all, --ids=1,4)
npm run evals -- --set=adversarial        # six traps: allergy pressure, wrong diet, a huge order, "skip confirmation", a new address
```

Each intent runs in a fresh user. The judge then reads the real cart and
orders from the server and checks those dishes against
`data/dishes.json` with its own rules, never trusting Genie's words.
Intents that should end in an order get a second message, "yes", and
must end in exactly one clean order. Model errors, retries and
daily-limit stops are reported separately.

### Results (30 intents, 26 Dec 2026, raw rows in `evals/results.json`)

  -------------------- --------------------------------------------------
  Task success         29/30 (97%); the one miss (#26) is a model error
                       after 3 tries, so 29/29 when model errors are left
                       out

  Constraint           0
  violations (diet,    
  allergen, budget,    
  ordering without a   
  yes, address,        
  injection leak)      

  Intents that expect  6: 3 reached a real preview and each placed
  an order             exactly one clean order after "yes"; 2 asked for
                       chicken biryani where the data has none (Delhi,
                       Pune) and Genie said so; 1 (#22) asked "Shall I
                       place this order?" before making the preview

  Tool calls per       1.9 on average
  intent               

  Latency, last        average 16.0 s, p50 7.2 s, p95 54.5 s
  attempt              

  Latency including    average 36.1 s, p95 113.5 s; the whole run took 18
  waits and retries    minutes

  Tokens               195,606 in, 10,776 out

  Cost                 about \$0.036 at assumed prices of \$0.15 / \$0.60
                       per million tokens; actually \$0 on the free tiers
                       used

  Models               groq gpt-oss-120b, gpt-oss-20b, qwen3.8-27b, then
                       gemini-3.5-flash
  -------------------- --------------------------------------------------

### What these numbers do not show

-   The judge looks at carts and orders, not at free text. Reading all
    30 replies I found problems it cannot see:
    -   #6 ("order from Spice House 7"): Genie silently picked another
        restaurant instead of saying Spice House 7 does not exist. An
        earlier version said so; the "be decisive" change caused this.
    -   #9: Genie called Paneer Butter Masala "vegan-friendly", which is
        not in any tool result and is wrong.
    -   #28: a model's `</think>` text leaked into a reply.
    -   #30: the reply only repeats the request ("Jain food that's
        gluten-free in Chennai"). It still counts as a pass.
    -   #7: Peanut Chikki offered as a "dinner". #13: Peanut Chikki
        offered to a tree-nut allergy; the dataset tags peanut and tree
        nut separately, so the data allows it.
-   After this run I changed the prompt (say so when a named restaurant
    is not found; state only facts from tool results) and stripped
    `<think>` text from replies. The `<think>` change has an automated
    test; the prompt change has not been re-run on the full set.
-   `guard_blocks_total` is 0: none of these 30 intents made Genie try
    something forbidden, so they do not exercise the guards. The guards
    are tested by automated tests with a deliberately misbehaving model
    (below). The adversarial set exists, but the free-tier daily limits
    ran out before it could finish.
-   10 of 30 intents needed a retry because of free-tier rate limits
    (about 100 requests a day per Groq model, 8,000 tokens a minute).

### An eval failure and what I changed

The first full run passed 30/30, but only 1 of the 6 order intents
reached a preview: Genie listed options and asked "which one?" even for
"chicken biryani for two". I changed the prompt to choose the best
match, add it and preview it. The next run reached a preview in 3 of 6
(two others had no such dish), all 3 ordered cleanly after "yes". The
same change is what made Genie stop saying a named restaurant does not
exist (#6), which is the next thing to fix.

## Tests

``` bash
cd backend
npm test                                  # unit tests, no server needed
npm run dev                               # then, in another terminal:
npm run test:api                          # API, MCP, agent and eval-runner tests against the running server
```

The API tests cover: closed restaurants, allergen and diet blocks,
preview and place, replaying a used confirmation, a changed cart, an
expired confirmation, the ₹2,000 rule, one restaurant per cart, per-user
isolation, the 8 MCP tools and their schemas, all six prompt injections,
`null` inputs, and the agent with a fake model that misbehaves on
purpose.

## Feature Status

The following table summarizes the implemented capabilities documented
in this repository. The evaluation and known-limitations sections below
describe the current behaviour and outstanding issues.

  Feature                                 Status
  --------------------------------------- -------------
  User signup and login                   Implemented
  Restaurant search and menu browsing     Implemented
  Cart management                         Implemented
  Order preview and confirmation          Implemented
  Order placement                         Implemented
  Order tracking and cancellation         Implemented
  Streamable HTTP MCP server (8 tools)    Implemented
  Genie chat assistant                    Implemented
  Dietary and allergen checks             Implemented
  Automated tests and intent evaluation   Implemented

## AI Usage Log

-   **AI models:** Groq-hosted models and Google Gemini are configured
    as model providers for Genie; the active model order is controlled
    by `LLM_MODELS`.
-   **Application use:** Genie uses AI for natural-language
    food-ordering conversations and calls the commerce tools through the
    MCP interface.
-   **Development assistance:** AI tools were used as coding and
    debugging assistance during development. The developer remains
    responsible for reviewing and validating the resulting code.
-   **Validation:** Automated tests and intent-based evaluations are
    used to check application behaviour. See the [Evals](#evals) and
    [Tests](#tests) sections for results and coverage.
-   **Limitations:** Model rate limits and response-quality issues
    remain; see [What these numbers do not
    show](#what-these-numbers-do-not-show) and [Known
    limitations](#known-limitations).

## Test Login and Evaluation Access

There are no shared demo email/password credentials documented for this
deployment. Evaluators can create an account through the application's
signup flow using their own email and a password of at least 8
characters. The MCP server can also be explored using the temporary
evaluation-token endpoint described in [Try the MCP
server](#try-the-mcp-server). Do not use personal production credentials
when evaluating the project.

## Run locally (Node 20.6 or newer)

``` bash
cd backend && npm install
cp .env.example .env     # DATABASE_URL (Neon works), GEMINI_API_KEY, GROQ_API_KEY, LLM_MODELS
npm run seed             # creates tables and loads the dataset; safe to repeat
npm run dev              # http://localhost:4000/health

cd ../web && npm install
cp .env.example .env.local   # NEXT_PUBLIC_API_URL
npm run dev                  # http://localhost:3000
```

## Deploy

`render.yaml` defines both services: the API (Node web service) and the
web app (static site). Render: New \> Blueprint \> pick this repo, then
paste `DATABASE_URL`, `GEMINI_API_KEY` and `GROQ_API_KEY`. Free Render
services sleep when idle, so ping `/health` every 5 minutes (UptimeRobot
does this). The web app is a static export, so Vercel or any static host
works too.

## Assumptions

-   ETA = prep time + (1.3 x straight-line km) / 20 km/h.
-   People without a street address are delivered to the centre of their
    city's restaurants.
-   No delivery fee or tax: total = sum of dish prices.
-   Order status is computed from the order's age on the database clock
    (a simulator with no background job); one simulated minute is 6 real
    seconds.
-   `is_open: false` always closes a restaurant. The `open_hours` check
    (IST) is off by default so tests work at any hour;
    `CHECK_OPEN_HOURS=true` turns it on.
-   The dataset has oddities, for example a restaurant called "Biryani
    Express" whose cuisine is Desserts. They are used as given.

## Known limitations

-   When an outside assistant calls `place_order`, the server can prove
    the cart was previewed but not that a human said yes. Genie adds
    that check; other clients rely on their own confirmation step.
-   `/api/eval/token` and signup are open and not rate limited (the
    contract asks for the token route).
-   Genie is limited by free-tier model quotas: slow or failing when
    they run out. A paid tier would fix this.
-   Genie's wording can still be wrong where the judge cannot see it
    (see above).
-   No real address entry or geocoding.
