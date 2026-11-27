// Shared domain types for the StackGuard discount engine.
// These are platform-agnostic on purpose: the Shopify Function maps Shopify's
// input INTO these shapes, and the admin preview uses the same shapes. One model.

export type DiscountType =
  | 'percentage'
  | 'fixed'
  | 'buyXgetY'
  | 'buyXgetYCheapest'
  | 'buyAgetB'
  | 'anyNforX'
  | 'tiered';
export type RuleScope = 'line' | 'order';

/** One step of a tiered/volume rule: at `min` (quantity for line scope, spend
 *  for order scope) or above, apply `percent` off. Highest qualifying tier wins. */
export interface DiscountTier {
  min: number;
  percent: number;
}

export interface LineItem {
  id: string;
  title: string;
  quantity: number;
  unitPrice: number;
  /** Original price if the item is already on sale; null otherwise. */
  compareAtPrice: number | null;
  /** The product's global ID — used for product/collection targeting. */
  productId?: string;
  collections: string[];
  productTags: string[];
}

export interface Cart {
  lines: LineItem[];
  customerTags: string[];
  /** Discount codes the buyer has entered at checkout (lower/normalized by the
   *  caller). Used by rules that are gated behind a code. */
  enteredCodes?: string[];
}

export interface RuleFilter {
  collections?: string[];
  productTags?: string[];
  minQuantity?: number;
  /**
   * Target specific products by global ID. When set, the rule only applies to
   * lines whose productId is in this list (collections are expanded to product
   * IDs at rule-save time). Empty/undefined = applies to all products.
   */
  productIds?: string[];
}

export interface RuleConditions {
  /** Require ANY of these customer tags. */
  customerTags?: string[];
  minSubtotal?: number;
  /** ISO date string. */
  startsAt?: string;
  /** ISO date string. */
  endsAt?: string;
  /** Gate the rule behind a discount code: it only applies when the buyer has
   *  entered this code at checkout. Case-insensitive (compared normalized). */
  requiresCode?: string;
}

export interface Rule {
  id: string;
  name: string;
  /** Lower number applies first — this is the merchant-controlled order of application. */
  priority: number;
  scope: RuleScope;
  type: DiscountType;
  /** Percent (0-100) for 'percentage', or a currency amount for 'fixed'.
   *  Ignored by types that carry their own params (buyXgetY, tiered). */
  value: number;
  /** buyXgetY / buyAgetB: pay for `buy`, get `get` free (e.g. 2+1). */
  buy?: number;
  get?: number;
  /** buyAgetB: the trigger products (A). The reward products (B) are the
   *  rule's normal targeting (`filter.productIds`); `value` = % off B (100=free). */
  buyProductIds?: string[];
  /** anyNforX: take `bundleSize` matching items for `bundlePrice` total. */
  bundleSize?: number;
  bundlePrice?: number;
  /** tiered: volume/spend breaks (highest qualifying tier wins). */
  tiers?: DiscountTier[];
  /** If true, blocks any other discount on the same target. */
  exclusive?: boolean;
  /** Skip lines that are already on sale. */
  excludeOnSaleItems?: boolean;
  /** Base the % off on compareAtPrice instead of the current price. */
  calculateFromCompareAt?: boolean;
  filter?: RuleFilter;
  conditions?: RuleConditions;
}

export interface Guardrails {
  /** Hard ceiling on total discount as a % of the original cart subtotal. */
  maxTotalDiscountPercent?: number;
  /**
   * Optional hard ceiling on any single line's discount as a % of its price —
   * a true per-product margin floor (no item sold below this share of price).
   */
  maxDiscountPercentPerItem?: number;
}

export interface TraceEntry {
  rule: string;
  applied: boolean;
  reason?: string;
  target?: string;
  discount?: number;
  exclusive?: boolean;
}

export interface LineResult {
  title: string;
  was: number;
  now: number;
}

export interface EvaluationResult {
  originalSubtotal: number;
  finalSubtotal: number;
  totalDiscount: number;
  effectivePercentOff: number;
  capApplied: boolean;
  lines: LineResult[];
  /** Human-readable explanation of every rule decision — the "why this price" audit. */
  trace: TraceEntry[];
}
