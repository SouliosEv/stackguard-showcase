import { applyPlan, evaluate } from '@stackguard/core';
import type { Cart, Rule, Guardrails, Plan } from '@stackguard/core';
import {
  ProductDiscountSelectionStrategy,
  type CartInput,
  type CartLinesDiscountsGenerateRunResult,
} from '../generated/api';

export function cartLinesDiscountsGenerateRun(
  input: CartInput,
): CartLinesDiscountsGenerateRunResult {
  if (!input.cart.lines.length) return { operations: [] };

  const raw = input.shop.metafield?.value;
  if (!raw) return { operations: [] };

  let rules: Rule[];
  let guardrails: Guardrails;
  try {
    const config = JSON.parse(raw) as {
      rules?: Rule[];
      guardrails?: Guardrails;
      plan?: Plan;
    };
    // The admin writes the shop's plan into the config. Configs saved before
    // plans existed have none, so they keep running everything as before.
    const limited = applyPlan(
      config.rules ?? [],
      config.guardrails ?? {},
      config.plan ?? 'pro',
    );
    rules = limited.rules;
    guardrails = limited.guardrails;
  } catch {
    return { operations: [] };
  }

  if (!rules.length) return { operations: [] };

  const cart: Cart = {
    customerTags: [],
    // Buyer-entered codes drive code-gated rules (conditions.requiresCode).
    enteredCodes: (input.enteredDiscountCodes ?? []).map((c) => c.code),
    lines: input.cart.lines.map((line) => {
      // Only ProductVariant merchandise carries title/product (via the inline
      // fragment). Read defensively — `__typename` isn't in the input at runtime.
      const variant = line.merchandise as {
        title?: string;
        product?: { id?: string };
      };
      return {
        id: line.id,
        title: variant.title ?? line.id,
        productId: variant.product?.id,
        quantity: line.quantity,
        unitPrice: Number(line.cost.amountPerQuantity.amount),
        compareAtPrice: line.cost.compareAtAmountPerQuantity
          ? Number(line.cost.compareAtAmountPerQuantity.amount)
          : null,
        collections: [],
        productTags: [],
      };
    }),
  };

  const result = evaluate(cart, rules, guardrails);

  // Shopify allows at most ONE productDiscountsAdd operation, holding one
  // candidate per discounted line, applied together via the All strategy.
  const candidates = [];

  for (let i = 0; i < input.cart.lines.length; i++) {
    const lineDiscount = result.lines[i].was - result.lines[i].now;
    if (lineDiscount <= 0) continue;

    // Short, customer-facing label showing THIS line's discount (the full
    // rule-by-rule trace lives in the merchant admin preview). Using the
    // per-line percent — the cart-wide percent would mislead when a rule
    // targets only some products.
    const linePercent =
      Math.round((lineDiscount / result.lines[i].was) * 10000) / 100;
    const message = result.capApplied
      ? `StackGuard: ${linePercent}% off (capped)`
      : `StackGuard: ${linePercent}% off`;

    candidates.push({
      message,
      targets: [{ cartLine: { id: input.cart.lines[i].id } }],
      value: {
        fixedAmount: {
          amount: lineDiscount.toFixed(2),
          appliesToEachItem: false,
        },
      },
    });
  }

  if (!candidates.length) return { operations: [] };

  return {
    operations: [
      {
        productDiscountsAdd: {
          candidates,
          selectionStrategy: ProductDiscountSelectionStrategy.All,
        },
      },
    ],
  };
}
