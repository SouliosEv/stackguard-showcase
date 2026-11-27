// Run with:  npm test   (see package.json)
// The free/Pro split. The checkout Function and the admin preview both rely on
// applyPlan(), so these pin down exactly what a free shop gets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyPlan } from '../src/plan.ts';
import { evaluate } from '../src/engine.ts';
import type { Cart, Rule } from '../src/types.ts';

const pct = (id: string, priority: number, value = 10): Rule => ({
  id, name: id, priority, scope: 'line', type: 'percentage', value,
});

test('Pro passes every rule and guardrail through untouched', () => {
  const rules: Rule[] = [
    pct('a', 1),
    { id: 'bogo', name: 'bogo', priority: 2, scope: 'line', type: 'buyXgetY', value: 0, buy: 2, get: 1 },
  ];
  const guardrails = { maxTotalDiscountPercent: 30, maxDiscountPercentPerItem: 20 };
  const r = applyPlan(rules, guardrails, 'pro');
  assert.deepEqual(r.rules, rules);
  assert.deepEqual(r.guardrails, guardrails);
  assert.equal(r.blocked.length, 0);
});

test('Free blocks Pro-only rule types and code-gated rules', () => {
  const rules: Rule[] = [
    pct('ok', 1),
    { id: 'tier', name: 'tier', priority: 2, scope: 'line', type: 'tiered', value: 0, tiers: [{ min: 2, percent: 10 }] },
    { ...pct('code', 3), conditions: { requiresCode: 'VIP' } },
  ];
  const r = applyPlan(rules, {}, 'free');
  assert.deepEqual(r.rules.map((x) => x.id), ['ok']);
  assert.deepEqual(r.blocked.map((b) => b.rule.id), ['tier', 'code']);
});

test('Free runs at most 3 rules, lowest priority number first', () => {
  const rules = [pct('d', 4), pct('a', 1), pct('c', 3), pct('b', 2)];
  const r = applyPlan(rules, {}, 'free');
  assert.deepEqual(r.rules.map((x) => x.id), ['a', 'b', 'c']);
  assert.deepEqual(r.blocked.map((b) => b.rule.id), ['d']);
});

test('Free keeps the cart-wide cap but drops the per-item cap', () => {
  const r = applyPlan([pct('a', 1)], { maxTotalDiscountPercent: 25, maxDiscountPercentPerItem: 5 }, 'free');
  assert.deepEqual(r.guardrails, { maxTotalDiscountPercent: 25 });
});

test('Free: the cart-wide cap still holds a stack in check end to end', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [{ id: '1', title: 'Jacket', quantity: 1, unitPrice: 100, compareAtPrice: null, collections: [], productTags: [] }],
  };
  const limited = applyPlan([pct('a', 1, 20), pct('b', 2, 20)], { maxTotalDiscountPercent: 30 }, 'free');
  const result = evaluate(cart, limited.rules, limited.guardrails);
  assert.equal(result.finalSubtotal, 70);
  assert.equal(result.capApplied, true);
});
