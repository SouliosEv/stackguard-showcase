// Discount strategies — one per discount TYPE.
//
// The engine (engine.ts) owns the cross-cutting concerns that are the same for
// every discount: priority ordering, targeting/matching, exclusivity locking,
// guardrails, and the trace. A strategy only answers the type-specific question:
//   "how much money does THIS type take off?"
//
// Adding a new discount type = add one strategy here and register it below.
// Nothing else in the engine changes. Each strategy is tiny and unit-testable.

import type { Cart, DiscountTier, LineItem, Rule } from './types.ts';

/** A line eligible for a cart-level strategy (already matched/unlocked). */
export interface EligibleLine {
  /** Index into the engine's line state — name it back in the allocation. */
  index: number;
  line: LineItem;
  /** Price still left to discount, per unit. */
  remainingPerUnit: number;
}

/** A cart-level strategy assigns a total discount to specific lines by index. */
export interface Allocation {
  index: number;
  discount: number;
}

export interface DiscountStrategy {
  type: Rule['type'];
  /**
   * Total currency discount for one matched line (across ALL its units), given
   * the price still left to discount per unit. Return 0 / omit for types that
   * don't apply per line. The engine converts this to a per-unit discount.
   */
  lineTotal?(rule: Rule, line: LineItem, remainingPerUnit: number): number;
  /**
   * Total currency discount for the whole cart (order scope), given the cart's
   * current remaining subtotal. Omit for types that aren't order-level.
   */
  orderTotal?(rule: Rule, subtotalNow: number): number;
  /**
   * Cart-level: look across ALL eligible lines at once and assign discounts to
   * specific lines (e.g. "cheapest free", bundles). `cart` is the full cart for
   * types that depend on other lines (e.g. a trigger product). When present,
   * the engine uses this instead of the per-line / order paths.
   */
  applyCart?(rule: Rule, eligible: EligibleLine[], cart: Cart): Allocation[];
}

/** Highest tier whose threshold (`min`) the value meets; 0 if none. */
function tierPercent(tiers: DiscountTier[] | undefined, value: number): number {
  if (!tiers?.length) return 0;
  return tiers
    .filter((t) => value >= t.min)
    .reduce((best, t) => (t.percent > best ? t.percent : best), 0);
}

const percentage: DiscountStrategy = {
  type: 'percentage',
  lineTotal: (rule, line, remaining) => remaining * (rule.value / 100) * line.quantity,
  orderTotal: (rule, subtotal) => subtotal * (rule.value / 100),
};

const fixed: DiscountStrategy = {
  type: 'fixed',
  // `value` is per unit at line scope (matches existing behavior), capped so it
  // never exceeds the remaining price.
  lineTotal: (rule, line, remaining) => Math.min(rule.value, remaining) * line.quantity,
  orderTotal: (rule, subtotal) => Math.min(rule.value, subtotal),
};

// Buy X get Y free, same product. For every group of (buy + get) units, `get`
// of them are free. Per line (same product), so the freed units are this line's.
const buyXgetY: DiscountStrategy = {
  type: 'buyXgetY',
  lineTotal: (rule, line, remaining) => {
    const buy = rule.buy ?? 0;
    const get = rule.get ?? 0;
    const group = buy + get;
    if (group <= 0) return 0;
    const freeUnits = Math.floor(line.quantity / group) * get;
    return freeUnits * remaining;
  },
};

// Tiered / volume breaks. At line scope the threshold is quantity; at order
// scope it's spend. Highest qualifying tier's percent applies.
const tiered: DiscountStrategy = {
  type: 'tiered',
  lineTotal: (rule, line, remaining) =>
    remaining * (tierPercent(rule.tiers, line.quantity) / 100) * line.quantity,
  orderTotal: (rule, subtotal) =>
    subtotal * (tierPercent(rule.tiers, subtotal) / 100),
};

// Buy X get Y where the FREE units are the cheapest across all matched lines
// (the classic "buy 3 from the collection, cheapest one free"). Operates on
// units pooled from every eligible line, not one line at a time.
const buyXgetYCheapest: DiscountStrategy = {
  type: 'buyXgetYCheapest',
  applyCart: (rule, eligible) => {
    const buy = rule.buy ?? 0;
    const get = rule.get ?? 0;
    const group = buy + get;
    if (group <= 0) return [];

    // Pool every unit across eligible lines, tagged with its line index.
    const units: { index: number; price: number }[] = [];
    for (const el of eligible) {
      for (let i = 0; i < el.line.quantity; i++) {
        units.push({ index: el.index, price: el.remainingPerUnit });
      }
    }
    const freeCount = Math.floor(units.length / group) * get;
    if (freeCount <= 0) return [];

    // The cheapest `freeCount` units are free.
    units.sort((a, b) => a.price - b.price);
    const byLine = new Map<number, number>();
    for (const u of units.slice(0, freeCount)) {
      byLine.set(u.index, (byLine.get(u.index) ?? 0) + u.price);
    }
    return [...byLine].map(([index, discount]) => ({ index, discount }));
  },
};

// Pool every unit across eligible lines, tagged with its line index.
function poolUnits(eligible: EligibleLine[]): { index: number; price: number }[] {
  const units: { index: number; price: number }[] = [];
  for (const el of eligible) {
    for (let i = 0; i < el.line.quantity; i++) {
      units.push({ index: el.index, price: el.remainingPerUnit });
    }
  }
  return units;
}

// Any N of the targeted items for a fixed total price X (mix-and-match group
// price). Fills bundles with the most expensive units first so the customer
// gets the best deal; the discount is spread across the bundle's units.
const anyNforX: DiscountStrategy = {
  type: 'anyNforX',
  applyCart: (rule, eligible) => {
    const n = rule.bundleSize ?? 0;
    const x = rule.bundlePrice ?? 0;
    if (n <= 0) return [];
    const units = poolUnits(eligible).sort((a, b) => b.price - a.price);
    const groups = Math.floor(units.length / n);
    const byLine = new Map<number, number>();
    for (let g = 0; g < groups; g++) {
      const groupUnits = units.slice(g * n, g * n + n);
      const sum = groupUnits.reduce((s, u) => s + u.price, 0);
      if (sum <= x) continue; // not a discount
      const keep = x / sum; // each unit keeps this fraction of its price
      for (const u of groupUnits) {
        const disc = u.price * (1 - keep);
        if (disc > 0) byLine.set(u.index, (byLine.get(u.index) ?? 0) + disc);
      }
    }
    return [...byLine].map(([index, discount]) => ({ index, discount }));
  },
};

// Buy A, get B. Requires `buy` units of a trigger product (A, anywhere in the
// cart) to discount `get` units of the targeted reward products (B) by `value`%
// (100 = free). The cheapest eligible B units are rewarded.
const buyAgetB: DiscountStrategy = {
  type: 'buyAgetB',
  applyCart: (rule, eligible, cart) => {
    const buy = rule.buy ?? 1;
    const get = rule.get ?? 1;
    const pct = rule.value ?? 100;
    const triggers = rule.buyProductIds ?? [];
    if (!triggers.length || buy <= 0 || get <= 0) return [];

    const countA = cart.lines.reduce(
      (s, l) => s + (l.productId && triggers.includes(l.productId) ? l.quantity : 0),
      0,
    );
    let rewardUnits = Math.floor(countA / buy) * get;
    if (rewardUnits <= 0) return [];

    const units = poolUnits(eligible).sort((a, b) => a.price - b.price);
    const byLine = new Map<number, number>();
    for (const u of units) {
      if (rewardUnits <= 0) break;
      const disc = u.price * (pct / 100);
      if (disc > 0) byLine.set(u.index, (byLine.get(u.index) ?? 0) + disc);
      rewardUnits--;
    }
    return [...byLine].map(([index, discount]) => ({ index, discount }));
  },
};

export const STRATEGIES: Record<string, DiscountStrategy> = {
  percentage,
  fixed,
  buyXgetY,
  buyXgetYCheapest,
  buyAgetB,
  anyNforX,
  tiered,
};
