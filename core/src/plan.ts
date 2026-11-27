// Free vs Pro — what each plan unlocks.
//
// Lives in core for the same reason evaluate() does: the checkout Function, the
// admin preview and the admin's save check must all apply EXACTLY the same
// limits, or the preview would promise discounts checkout won't give.

import type { DiscountType, Guardrails, Rule } from './types.ts';

export type Plan = 'free' | 'pro';

/** Most rules a free shop can have running at once. */
export const FREE_RULE_LIMIT = 3;

/** Discount types on the free plan. Every other type needs Pro. */
export const FREE_RULE_TYPES: readonly DiscountType[] = ['percentage', 'fixed'];

/** Why a rule needs Pro, or null when the free plan covers it. */
export function proOnlyReason(rule: Rule): string | null {
  if (!FREE_RULE_TYPES.includes(rule.type)) return 'this discount type needs Pro';
  if (rule.conditions?.requiresCode) return 'code-gated rules need Pro';
  return null;
}

export interface PlanLimits {
  /** Rules that run under the plan. */
  rules: Rule[];
  /** Guardrails that run under the plan. */
  guardrails: Guardrails;
  /** Rules the plan switched off, each with the reason. */
  blocked: { rule: Rule; reason: string }[];
}

/**
 * Applies a plan's limits to a saved config. Pro passes everything through.
 * Free keeps percentage/fixed rules without a code gate, up to FREE_RULE_LIMIT
 * (lowest priority number first, matching the engine's order), and drops the
 * per-item cap — the cart-wide cap stays free.
 */
export function applyPlan(rules: Rule[], guardrails: Guardrails, plan: Plan): PlanLimits {
  if (plan === 'pro') return { rules, guardrails, blocked: [] };

  const allowed: Rule[] = [];
  const blocked: PlanLimits['blocked'] = [];
  for (const rule of [...rules].sort((a, b) => a.priority - b.priority)) {
    const reason = proOnlyReason(rule);
    if (reason) {
      blocked.push({ rule, reason });
    } else if (allowed.length >= FREE_RULE_LIMIT) {
      blocked.push({ rule, reason: `the free plan runs up to ${FREE_RULE_LIMIT} rules` });
    } else {
      allowed.push(rule);
    }
  }

  const freeGuardrails: Guardrails = { ...guardrails };
  delete freeGuardrails.maxDiscountPercentPerItem;
  return { rules: allowed, guardrails: freeGuardrails, blocked };
}
