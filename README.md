# StackGuard

**Safe discount stacking for Shopify.** StackGuard let merchants combine several
discounts on one order while enforcing a hard margin guardrail, and it explained
every price it produced.

> **Status: retired.** StackGuard was approved and listed on the Shopify App
> Store (July 2026) and wound down in November 2026. The code is published here
> as a portfolio project.
>
> This is a curated snapshot of the source. The full development history and the
> production deployment configuration live in a private repository.

## What it did

- **Stacks discounts.** Supports percentage, fixed amount, order-level, buy X get Y,
  cheapest-item-free, buy A get B, tiered/volume breaks and "any N for $X"
  bundles, with priority ordering, targeting (products, collections, tags, min
  quantity/spend) and exclusivity.
- **Guards the margin.** Two optional caps run after all rules. A per-item cap
  clamps each line to a % of its own price. A cart-wide cap scales every discount
  down *proportionally* when the total goes over the limit. Checkout is never
  blocked, and the customer still gets the best discount the merchant allows.
- **Explains itself.** Every evaluation returns a `trace[]`, a plain-language
  audit log of each rule that was applied or skipped and why. The admin shows a
  live "why this price" preview while the merchant edits rules.

## Screenshots

**The guardrail in action.** A stack of rules gives 44% off. The merchant sets a
30% max total discount and saves. The preview, which uses the same engine as
checkout, scales the discounts down to 30% and logs the cap in the decision trace.

![Setting a 30% guardrail caps a 44% discount stack](docs/screenshots/guardrail-demo.gif)

**"Why this price" preview.** A sample cart run through the same engine as checkout,
with a decision trace showing which rules applied and why the others were skipped.

![Preview with decision trace](docs/screenshots/preview-trace.png)

**Live checkout.** Stacked discounts scaled down by the margin guardrail, so each
line is labelled as capped.

<img src="docs/screenshots/checkout-capped.png" alt="Checkout with capped StackGuard discounts" width="460">

**Admin.** Checkout activation, exclusive mode, the guardrail caps and the rule list
(here with seven discount types).

![Admin settings and guardrail](docs/screenshots/admin-settings.png)

![Rules list](docs/screenshots/rules.png)

## Architecture

```
core/                          @stackguard/core: platform-agnostic discount engine
  src/engine.ts                evaluate(cart, rules, guardrails, now): a pure function
  src/strategies.ts            One strategy per discount type (Strategy pattern)
  src/plan.ts                  Free vs Pro limits, shared by checkout and admin
  test/                        17 behavioural tests, one per merchant scenario
extensions/discount-stacking/  Shopify Function (TypeScript → WebAssembly)
  src/                         Maps the Shopify cart into core types, calls evaluate()
  tests/fixtures/              11 golden input → output fixtures run against the Wasm build
app/                           Embedded admin app (React Router 7 + Polaris)
  routes/app._index.tsx        Rule editor, guardrails, live preview, activation, billing
  routes/webhooks.*            Uninstall, scope updates and the mandatory GDPR webhooks
prisma/                        Session storage (PostgreSQL)
```

**The key design decision: one engine, two runtimes.** The same pure
`evaluate()` runs inside the checkout Function (compiled to Wasm on Shopify's
infrastructure) and in the merchant's browser for the admin preview. What the
merchant previews is exactly what the customer gets, because discount logic
exists in only one place. Plan limits (`applyPlan`) live in `core` for the same
reason.

```
Merchant edits rules ──► JSON in shop metafield  stackguard/config
                                    │
        ┌───────────────────────────┴───────────────────────────┐
        ▼                                                       ▼
Admin preview (browser)                              Checkout Function (Wasm)
evaluate(cart, rules, guardrails)                    reads the metafield, maps the cart,
shows the result + trace                             evaluate(...) → discount operations
```

Other notes:
- **Rules are plain data**, a flat declarative list rather than objects owned by
  products. That keeps them serialisable into a single metafield and easy to debug.
- **Adding a discount type** means one strategy plus one registry entry plus one
  test. The engine doesn't change.
- **Money precision:** per-unit discounts stay at full precision internally and
  are rounded only at the output boundary, so lump discounts stay exact.
- **Stateless backend:** merchant config lives in Shopify metafields. The database
  holds only OAuth sessions, so the server is a thin admin host.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the engine model, the discount type
catalogue and the guardrail order.

## Shipping it

Beyond the code, the project went through the full path to a public app:

- Shopify App Store review: GDPR webhooks, privacy policy, review fixes, approval
- Billing through Shopify Managed Pricing (Free plan + Pro subscription), with plan
  limits enforced identically at checkout and in the admin
- Dockerised deployment (Node 22, pnpm workspace, Prisma migrations at boot)
- Admin API version upkeep, and an in-app review request through App Bridge

## Tech stack

TypeScript · Shopify Functions (Wasm) · React Router 7 · Polaris web components ·
App Bridge · Shopify Admin GraphQL API · Prisma · PostgreSQL · Docker ·
Node's built-in test runner · Vitest

## Running it

Prerequisites: Node 22, pnpm, the [Shopify CLI](https://shopify.dev/docs/apps/tools/cli)
and a Shopify Partner account with a development store.

```shell
pnpm install

# Engine tests (no Shopify needed)
cd core && pnpm test

# Function tests (golden fixtures against the Wasm build)
cd extensions/discount-stacking && pnpm test

# Run the app against your own dev store
cp shopify.app.toml.example shopify.app.toml   # then set your client_id and URLs
shopify app dev
```

## What I learned

The engineering worked. The business didn't. Discount stacking turned out to be
a crowded, low-price category, and Shopify now covers basic combining natively.
A paid search test showed that merchants do search for it, but very few clicked.
The lesson I'm taking to the next project is to **validate demand before
building**, with a landing page, merchant conversations or an ad test, while
changing direction is still cheap.
