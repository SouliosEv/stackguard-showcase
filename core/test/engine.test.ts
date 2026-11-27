// Run with:  npm test   (see package.json)
// These four scenarios each mirror a real merchant complaint from the research.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../src/engine.ts';
import type { Cart, Rule } from '../src/types.ts';

test('A — caps an unintended 35% stack at the merchant\'s 20% max', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: '1', title: 'Jacket', quantity: 1, unitPrice: 100, compareAtPrice: null, collections: ['outerwear'], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'sale', name: '15% seasonal sale', priority: 1, scope: 'line', type: 'percentage', value: 15 },
    { id: 'code', name: '20% welcome code', priority: 2, scope: 'order', type: 'percentage', value: 20 },
  ];
  const r = evaluate(cart, rules, { maxTotalDiscountPercent: 20 });
  assert.equal(r.effectivePercentOff, 20);
  assert.equal(r.finalSubtotal, 80);
  assert.equal(r.capApplied, true);
});

test('B — true stacking on a single line (native Shopify blocks this)', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'r', title: 'Red shirt', quantity: 1, unitPrice: 100, compareAtPrice: null, collections: ['shirts'], productTags: ['red'] },
    ],
  };
  const rules: Rule[] = [
    { id: 'shirts', name: '10% off shirts', priority: 1, scope: 'line', type: 'percentage', value: 10, filter: { collections: ['shirts'] } },
    { id: 'red', name: '20% off red', priority: 2, scope: 'line', type: 'percentage', value: 20, filter: { productTags: ['red'] } },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.finalSubtotal, 72); // 100 -> 90 -> 72
});

test('C — discount skips items already on sale', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'full', title: 'Full-price hat', quantity: 1, unitPrice: 50, compareAtPrice: null, collections: ['accessories'], productTags: [] },
      { id: 'clear', title: 'Clearance scarf', quantity: 1, unitPrice: 20, compareAtPrice: 40, collections: ['accessories'], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'code', name: '25% code (full price only)', priority: 1, scope: 'line', type: 'percentage', value: 25, excludeOnSaleItems: true },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.finalSubtotal, 57.5); // hat 37.5 + scarf 20
});

test('E — product targeting only discounts the selected product', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: '1', title: 'Targeted jacket', quantity: 1, unitPrice: 100, compareAtPrice: null, productId: 'gid://shopify/Product/1', collections: [], productTags: [] },
      { id: '2', title: 'Other scarf', quantity: 1, unitPrice: 40, compareAtPrice: null, productId: 'gid://shopify/Product/2', collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'p1', name: '20% off the jacket', priority: 1, scope: 'line', type: 'percentage', value: 20, filter: { productIds: ['gid://shopify/Product/1'] } },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.lines[0].now, 80); // jacket discounted
  assert.equal(r.lines[1].now, 40); // scarf untouched
});

test('F — per-item cap floors a single product even when cart-wide cap is fine', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: '1', title: 'Hydrogen', quantity: 1, unitPrice: 600, compareAtPrice: null, productId: 'gid://shopify/Product/1', collections: [], productTags: [] },
      { id: '2', title: 'Other', quantity: 1, unitPrice: 630, compareAtPrice: null, productId: 'gid://shopify/Product/2', collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'big', name: '60% off Hydrogen', priority: 1, scope: 'line', type: 'percentage', value: 60, filter: { productIds: ['gid://shopify/Product/1'] } },
  ];
  // Cart-wide 50% is satisfied (360 of 1230 = 29%), but the per-item 50% cap
  // must still floor Hydrogen to 50% off (300, not 360).
  const r = evaluate(cart, rules, { maxTotalDiscountPercent: 50, maxDiscountPercentPerItem: 50 });
  assert.equal(r.lines[0].now, 300); // Hydrogen capped at 50%
  assert.equal(r.lines[1].now, 630); // other untouched
  assert.equal(r.capApplied, true);
});

test('G — buy 2 get 1 free (2+1) frees one unit per group of three', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: '1', title: 'Tee', quantity: 3, unitPrice: 100, compareAtPrice: null, collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'bogo', name: '2+1 free', priority: 1, scope: 'line', type: 'buyXgetY', value: 0, buy: 2, get: 1 },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.lines[0].now, 200); // 3×100, one free → pay 200
});

test('H — tiered volume break applies the highest qualifying tier', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: '1', title: 'Widget', quantity: 5, unitPrice: 100, compareAtPrice: null, collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    {
      id: 't', name: 'volume break', priority: 1, scope: 'line', type: 'tiered', value: 0,
      tiers: [{ min: 3, percent: 10 }, { min: 5, percent: 15 }],
    },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.lines[0].now, 425); // qty 5 → 15% off → 500 → 425
});

test('I — buy 3, cheapest free (across different products)', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'a', title: 'Expensive', quantity: 2, unitPrice: 100, compareAtPrice: null, collections: [], productTags: [] },
      { id: 'b', title: 'Cheap', quantity: 1, unitPrice: 40, compareAtPrice: null, collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'c', name: 'buy 3 cheapest free', priority: 1, scope: 'line', type: 'buyXgetYCheapest', value: 0, buy: 2, get: 1 },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.lines[0].now, 200); // 2 expensive untouched
  assert.equal(r.lines[1].now, 0); // cheapest unit free
  assert.equal(r.totalDiscount, 40);
});

test('J — any 3 for $30 (mix-and-match group price)', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'a', title: 'A', quantity: 1, unitPrice: 20, compareAtPrice: null, collections: [], productTags: [] },
      { id: 'b', title: 'B', quantity: 1, unitPrice: 15, compareAtPrice: null, collections: [], productTags: [] },
      { id: 'c', title: 'C', quantity: 1, unitPrice: 10, compareAtPrice: null, collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'n', name: 'any 3 for $30', priority: 1, scope: 'line', type: 'anyNforX', value: 0, bundleSize: 3, bundlePrice: 30 },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.finalSubtotal, 30); // 45 -> 30
  assert.equal(r.totalDiscount, 15);
});

test('K — buy A get B free (different product)', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'board', title: 'Snowboard', quantity: 1, unitPrice: 600, compareAtPrice: null, productId: 'gid://shopify/Product/A', collections: [], productTags: [] },
      { id: 'wax', title: 'Wax', quantity: 1, unitPrice: 25, compareAtPrice: null, productId: 'gid://shopify/Product/B', collections: [], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    {
      id: 'ab', name: 'buy board get wax free', priority: 1, scope: 'line', type: 'buyAgetB',
      value: 100, buy: 1, get: 1,
      buyProductIds: ['gid://shopify/Product/A'],
      filter: { productIds: ['gid://shopify/Product/B'] },
    },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.lines[0].now, 600); // board untouched
  assert.equal(r.lines[1].now, 0); // wax free
});

test('L — code-gated rule only applies when the buyer enters the code', () => {
  const rules: Rule[] = [
    { id: 'g', name: '20% with SUMMER20', priority: 1, scope: 'line', type: 'percentage', value: 20, conditions: { requiresCode: 'SUMMER20' } },
  ];
  const line = { id: '1', title: 'Tee', quantity: 1, unitPrice: 100, compareAtPrice: null, collections: [], productTags: [] };

  // No code → rule is skipped, full price.
  const without = evaluate({ customerTags: [], lines: [line] }, rules, {});
  assert.equal(without.finalSubtotal, 100);

  // Wrong code → still skipped.
  const wrong = evaluate({ customerTags: [], lines: [line], enteredCodes: ['WINTER10'] }, rules, {});
  assert.equal(wrong.finalSubtotal, 100);

  // Right code (case-insensitive) → rule applies.
  const withCode = evaluate({ customerTags: [], lines: [line], enteredCodes: ['summer20'] }, rules, {});
  assert.equal(withCode.finalSubtotal, 80);
});

test('D — exclusive clearance blocks a stacking code', () => {
  const cart: Cart = {
    customerTags: [],
    lines: [
      { id: 'c', title: 'Clearance boots', quantity: 1, unitPrice: 100, compareAtPrice: null, collections: ['clearance'], productTags: [] },
    ],
  };
  const rules: Rule[] = [
    { id: 'clear', name: '40% clearance (exclusive)', priority: 1, scope: 'line', type: 'percentage', value: 40, exclusive: true, filter: { collections: ['clearance'] } },
    { id: 'code', name: '15% extra code', priority: 2, scope: 'line', type: 'percentage', value: 15 },
  ];
  const r = evaluate(cart, rules, {});
  assert.equal(r.finalSubtotal, 60); // only the 40% applies
});
