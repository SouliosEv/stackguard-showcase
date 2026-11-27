# StackGuard — Architecture

A Shopify app for **safe discount stacking**: stack multiple discounts, cap them
with a hard margin guardrail, and explain every price. The differentiator is the
**guardrail + explainability**, not the number of discount types.

## Monorepo layout

```
core/                         @stackguard/core — platform-agnostic discount engine
  src/types.ts                Domain types (Cart, LineItem, Rule, Guardrails, ...)
  src/strategies.ts           One strategy per discount TYPE (the extensible part)
  src/engine.ts               evaluate() — the orchestrator (pure function)
  test/engine.test.ts         Behavioural tests, one per real merchant scenario
extensions/discount-stacking/ Shopify Function (compiled to Wasm via Javy)
  src/*.graphql               Input queries (Shopify cart → our types)
  src/*.ts                    Maps Shopify input → core Cart, calls evaluate()
  tests/fixtures/*.json       Golden input→output fixtures (run at real Wasm)
app/                          Admin UI (React Router) + the rules/guardrail page
  routes/app._index.tsx       Loads/saves config metafield, runs the live preview
```

## The one rule that matters

**`evaluate()` in `core/` is the single source of truth.** It runs in *both* the
checkout Function and the admin preview, so what a merchant previews is exactly
what a customer gets. Never reimplement discount logic anywhere else.

## Data flow

```
Merchant edits rules ──► saved as JSON in shop metafield  stackguard/config
                                      │
        ┌─────────────────────────────┼─────────────────────────────┐
        ▼                                                            ▼
Admin preview (browser)                                  Checkout Function (Wasm)
imports @stackguard/core                                 reads shop metafield
runs evaluate(cart, rules, guardrails)                   maps cart → Cart
shows result + trace                                     runs evaluate(...)
                                                         emits one productDiscountsAdd
                                                         op with a candidate per line
```

Activation: the admin provisions an automatic app discount
(`discountAutomaticAppCreate`) that runs the Function at checkout; the discount id
is recorded in `stackguard/discount_id` (the reliable activation flag).

## The engine model (`core/`)

- **Rules are plain data**, not objects. A `Rule` has a `type`, a `scope`
  (`line` | `order`), declarative **targeting** (`filter`: productIds /
  collections / tags / minQuantity) and **conditions** (customer tags, min
  subtotal, date range). "Global / category / product discount" is just a rule's
  targeting — discounts are **not** owned by Product/Category objects. Keeping
  rules a flat declarative list is what makes them serialisable (one metafield)
  and debuggable (you can see every active rule in one place).
- **`evaluate(cart, rules, guardrails, now)` is a pure function** → returns
  `{ originalSubtotal, finalSubtotal, totalDiscount, effectivePercentOff,
  capApplied, lines[], trace[] }`. Same input → same output. The `trace[]` is a
  built-in audit log: every rule decision, applied or skipped, with a reason.
- **The engine owns the cross-cutting concerns** (the same for every type):
  priority ordering, targeting/matching, on-sale exclusion, exclusivity locking,
  the two guardrails (per-item clamp, then cart-wide scale), and the trace.
- Per-unit discounts are kept at **full precision internally** and rounded only
  at the output boundary, so lump discounts (BOGO) stay exact.

## Adding a discount type (the Strategy pattern)

A **strategy** answers only the type-specific question: *"how much money does
this type take off?"* — nothing else. To add a type:

1. Add a `DiscountStrategy` to `core/src/strategies.ts` implementing `lineTotal`
   (per matched line) and/or `orderTotal` (whole cart).
2. Register it in the `STRATEGIES` map.
3. Add a scenario test in `core/test/engine.test.ts`.

The engine doesn't change. That's the whole point.

```ts
const buyXgetY: DiscountStrategy = {
  type: 'buyXgetY',
  lineTotal: (rule, line, remaining) => {
    const group = (rule.buy ?? 0) + (rule.get ?? 0);
    if (group <= 0) return 0;
    return Math.floor(line.quantity / group) * (rule.get ?? 0) * remaining;
  },
};
```

## Discount type catalog (status)

| Type | Status | Notes |
|---|---|---|
| % off | ✅ engine + admin + checkout | |
| Fixed € off | ✅ engine + admin + checkout | per-unit at line scope |
| Order-level off | ✅ | it's `scope: 'order'`, orthogonal to type |
| Buy X get Y (same product) | ✅ engine + admin + preview | |
| Tiered / volume breaks | ✅ engine + admin + preview | qty tiers (line) or spend tiers (order) |
| Buy X get Y cheapest-free | ✅ engine + admin + preview | uses `applyCart`; pools units across targeted products, frees cheapest |
| Buy A get B (different product) | ✅ engine + admin + preview | trigger products (A) + reward targeting (B), `value`% off |
| "Any N for $X" (mix-and-match) | ✅ engine + admin + preview | `bundleSize` of targeted items for `bundlePrice` |
| Fixed bundle ("these together for $X") | 🟡 buildable on `applyCart` | needs a defined member set + price |
| Free gift that **adds** an item | ⚠️ platform limit | a discount Function can only discount existing lines, not add one; only works if the gift is already in the cart (then 100%-off it) |
| Free shipping | 🟡 stub | separate delivery Function target exists |

**Targeting/eligibility (cuts across all types):** product ✅, collection (planned:
expand to product ids on save), customer tag (planned), min spend/qty ✅ (engine),
schedule/date (engine; needs a reliable clock at checkout).

## Guardrails

Two independent, optional caps, both applied after rules:
1. **Per-item** (`maxDiscountPercentPerItem`) — clamp each line to a % of its own
   price (a true per-product margin floor). Applied first.
2. **Cart-wide** (`maxTotalDiscountPercent`) — scale all discounts down
   proportionally if the cart total exceeds the cap.

## Coupons — scope decision

StackGuard is the **brain** (decides discounts, keeps them margin-safe), not the
**mouth** (sending offers). In scope: code-*gated* discounts (same engine, behind
a code). Out of scope: generating/emailing coupons, unique per-customer codes,
loyalty — that's marketing/CRM tooling, a different product.
