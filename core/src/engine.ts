// StackGuard core engine — single source of truth.
//
// This is the TYPED version of the engine.js you already ran (all scenarios passed).
// The logic is identical. The SAME evaluate() is used in two places:
//   1. the Shopify discount Function (compiled to Wasm via Javy) at checkout
//   2. the admin preview, so what the merchant previews == what checkout does
// Never reimplement this logic anywhere else — one source of truth = no drift.

import type {
  Cart,
  Rule,
  Guardrails,
  EvaluationResult,
  LineItem,
  TraceEntry,
} from './types.ts';
import { STRATEGIES } from './strategies.ts';

const round = (n: number): number => Math.round(n * 100) / 100;
const anyOverlap = (a: string[] = [], b: string[] = []): boolean =>
  a.some((x) => b.includes(x));
const isOnSale = (line: LineItem): boolean =>
  line.compareAtPrice != null && line.compareAtPrice > line.unitPrice;
const lineBasePrice = (line: LineItem, fromCompareAt?: boolean): number =>
  fromCompareAt && line.compareAtPrice != null ? line.compareAtPrice : line.unitPrice;

interface LineState {
  line: LineItem;
  perUnitDiscount: number;
  locked: boolean;
}

function conditionsMet(
  rule: Rule,
  cart: Cart,
  subtotal: number,
  now: Date,
): { ok: boolean; why?: string } {
  const c = rule.conditions ?? {};
  if (c.customerTags?.length && !anyOverlap(c.customerTags, cart.customerTags ?? [])) {
    return { ok: false, why: 'customer not in required group' };
  }
  if (c.minSubtotal != null && subtotal < c.minSubtotal) {
    return { ok: false, why: `subtotal ${subtotal} below minimum ${c.minSubtotal}` };
  }
  if (c.startsAt && now < new Date(c.startsAt)) return { ok: false, why: 'not started yet' };
  if (c.endsAt && now > new Date(c.endsAt)) return { ok: false, why: 'expired' };
  if (c.requiresCode) {
    const want = c.requiresCode.trim().toLowerCase();
    const entered = (cart.enteredCodes ?? []).map((x) => x.trim().toLowerCase());
    if (!entered.includes(want)) {
      return { ok: false, why: `requires code "${c.requiresCode}"` };
    }
  }
  return { ok: true };
}

function lineMatches(rule: Rule, line: LineItem): boolean {
  const f = rule.filter ?? {};
  if (f.productIds?.length && !(line.productId && f.productIds.includes(line.productId))) {
    return false;
  }
  if (f.collections?.length && !anyOverlap(f.collections, line.collections ?? [])) return false;
  if (f.productTags?.length && !anyOverlap(f.productTags, line.productTags ?? [])) return false;
  if (f.minQuantity != null && line.quantity < f.minQuantity) return false;
  return true;
}

export function evaluate(
  cart: Cart,
  rules: Rule[],
  guardrails: Guardrails = {},
  now: Date = new Date(),
): EvaluationResult {
  const trace: TraceEntry[] = [];
  const lineState: LineState[] = cart.lines.map((line) => ({
    line,
    perUnitDiscount: 0,
    locked: false,
  }));

  const currentSubtotal = round(cart.lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0));

  // Apply in ascending priority — the merchant-controlled order of application.
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);

  for (const rule of sorted) {
    const cond = conditionsMet(rule, cart, currentSubtotal, now);
    if (!cond.ok) {
      trace.push({ rule: rule.name, applied: false, reason: cond.why });
      continue;
    }

    const strategy = STRATEGIES[rule.type];
    if (!strategy) {
      trace.push({ rule: rule.name, applied: false, reason: `unknown discount type "${rule.type}"` });
      continue;
    }

    // Cart-level strategies (e.g. cheapest-free) look across all matched lines.
    if (strategy.applyCart) {
      const eligible = lineState
        .map((st, index) => ({ st, index }))
        .filter(
          ({ st }) =>
            !st.locked &&
            !(rule.excludeOnSaleItems && isOnSale(st.line)) &&
            lineMatches(rule, st.line),
        )
        .map(({ st, index }) => ({
          index,
          line: st.line,
          remainingPerUnit: Math.max(
            0,
            lineBasePrice(st.line, rule.calculateFromCompareAt) - st.perUnitDiscount,
          ),
        }));

      let total = 0;
      for (const a of strategy.applyCart(rule, eligible, cart)) {
        if (a.discount <= 0) continue;
        const st = lineState[a.index];
        st.perUnitDiscount += a.discount / st.line.quantity;
        if (rule.exclusive) st.locked = true;
        total += a.discount;
      }
      if (total > 0) {
        trace.push({ rule: rule.name, applied: true, target: 'cart', discount: round(total) });
      } else {
        trace.push({ rule: rule.name, applied: false, reason: 'no eligible lines' });
      }
      continue;
    }

    if (rule.scope === 'line') {
      // Per matched line: the engine handles targeting, on-sale exclusion, and
      // exclusivity; the strategy decides how much comes off this line.
      let appliedToAny = false;
      for (const st of lineState) {
        const line = st.line;
        if (st.locked) continue;
        if (rule.excludeOnSaleItems && isOnSale(line)) continue;
        if (!lineMatches(rule, line)) continue;

        const base = lineBasePrice(line, rule.calculateFromCompareAt);
        const remainingPerUnit = Math.max(0, base - st.perUnitDiscount);
        // lineTotal is the whole-line discount; we keep per-unit at full
        // precision (a lump discount like BOGO doesn't divide evenly) and only
        // round at the output boundary below.
        const lineTotal = strategy.lineTotal?.(rule, line, remainingPerUnit) ?? 0;
        if (lineTotal <= 0) continue;

        st.perUnitDiscount += lineTotal / line.quantity;
        if (rule.exclusive) st.locked = true;
        appliedToAny = true;
        trace.push({
          rule: rule.name,
          applied: true,
          target: line.title,
          discount: round(lineTotal),
          exclusive: !!rule.exclusive,
        });
      }
      if (!appliedToAny) trace.push({ rule: rule.name, applied: false, reason: 'no eligible lines' });
    } else {
      // Order scope: a single cart-level discount spread across all lines.
      const subtotalNow = round(
        lineState.reduce((s, st) => s + (st.line.unitPrice - st.perUnitDiscount) * st.line.quantity, 0),
      );
      const d = round(strategy.orderTotal?.(rule, subtotalNow) ?? 0);
      if (d <= 0) {
        trace.push({ rule: rule.name, applied: false, reason: 'nothing left to discount' });
        continue;
      }
      const totalSpreadBase = subtotalNow || 1;
      for (const st of lineState) {
        const lineSubtotal = (st.line.unitPrice - st.perUnitDiscount) * st.line.quantity;
        const share = (lineSubtotal / totalSpreadBase) * d;
        st.perUnitDiscount += share / st.line.quantity;
      }
      trace.push({ rule: rule.name, applied: true, target: 'order subtotal', discount: d });
    }
  }

  let capApplied = false;

  // Per-item guardrail: clamp each line's discount to a % of its own price —
  // a hard per-product floor. Applied before the cart-wide cap so both hold.
  if (guardrails.maxDiscountPercentPerItem != null) {
    const perItemPct = guardrails.maxDiscountPercentPerItem;
    let clamped = false;
    for (const st of lineState) {
      const maxPerUnit = round(st.line.unitPrice * (perItemPct / 100));
      if (st.perUnitDiscount > maxPerUnit) {
        st.perUnitDiscount = maxPerUnit;
        clamped = true;
      }
    }
    if (clamped) {
      capApplied = true;
      trace.push({
        rule: 'GUARDRAIL: max discount per item',
        applied: true,
        reason: `each item capped at ${perItemPct}% off`,
      });
    }
  }

  // Guardrail: hard maximum total discount across the cart.
  let totalDiscount = round(lineState.reduce((s, st) => s + st.perUnitDiscount * st.line.quantity, 0));
  if (guardrails.maxTotalDiscountPercent != null && currentSubtotal > 0) {
    const cap = round(currentSubtotal * (guardrails.maxTotalDiscountPercent / 100));
    if (totalDiscount > cap) {
      const scale = cap / totalDiscount;
      for (const st of lineState) st.perUnitDiscount = round(st.perUnitDiscount * scale);
      totalDiscount = round(lineState.reduce((s, st) => s + st.perUnitDiscount * st.line.quantity, 0));
      capApplied = true;
      trace.push({
        rule: 'GUARDRAIL: max total discount',
        applied: true,
        reason: `capped at ${guardrails.maxTotalDiscountPercent}% (${cap})`,
      });
    }
  }

  const finalSubtotal = round(currentSubtotal - totalDiscount);
  return {
    originalSubtotal: currentSubtotal,
    finalSubtotal,
    totalDiscount,
    effectivePercentOff: currentSubtotal > 0 ? round((totalDiscount / currentSubtotal) * 100) : 0,
    capApplied,
    lines: lineState.map((st) => ({
      title: st.line.title,
      was: round(st.line.unitPrice * st.line.quantity),
      now: round((st.line.unitPrice - st.perUnitDiscount) * st.line.quantity),
    })),
    trace,
  };
}
