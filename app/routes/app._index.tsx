import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useActionData, useFetcher, useLoaderData, useNavigation, useSubmit } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { APP_HANDLE, authenticate, PRO_PRICE_LABEL } from "../shopify.server";
import { applyPlan, evaluate, FREE_RULE_LIMIT } from "@stackguard/core";
import type {
  Cart as CoreCart,
  Rule as CoreRule,
  LineItem as CoreLineItem,
  Plan,
} from "@stackguard/core";

type Scope = "line" | "order";
type DiscountType =
  | "percentage"
  | "fixed"
  | "buyXgetY"
  | "buyXgetYCheapest"
  | "buyAgetB"
  | "anyNforX"
  | "tiered";

interface RuleFilter {
  /** Product global IDs this rule is limited to. Empty = all products. */
  productIds?: string[];
}

interface DiscountTier {
  min: number;
  percent: number;
}

interface Rule {
  id: string;
  name: string;
  priority: number;
  scope: Scope;
  type: DiscountType;
  value: number;
  buy?: number;
  get?: number;
  buyProductIds?: string[];
  bundleSize?: number;
  bundlePrice?: number;
  tiers?: DiscountTier[];
  exclusive?: boolean;
  excludeOnSaleItems?: boolean;
  filter?: RuleFilter;
  /** Gate the rule behind a code: it only applies when the buyer enters it. */
  conditions?: { requiresCode?: string };
}

interface Config {
  rules: Rule[];
  guardrails: {
    maxTotalDiscountPercent?: number;
    maxDiscountPercentPerItem?: number;
  };
  /** Whether StackGuard's discount may combine with other discounts at
   *  checkout. false = Exclusive (nothing stacks on top → the guardrail always
   *  holds). Undefined/true = combines (today's default behavior). */
  combineWithOthers?: boolean;
  /** The shop's plan, written by the server (never trusted from the client)
   *  so the checkout Function applies the same limits as the admin. */
  plan?: Plan;
}

const emptyConfig: Config = { rules: [], guardrails: {} };

/** A line the merchant types into the preview's sample cart. */
interface SampleLine {
  id: string;
  title: string;
  unitPrice: number;
  quantity: number;
  /** Original price if on sale; empty string = not on sale. */
  compareAt: string;
  /** Real product GID, when linked via the picker — lets targeted rules match. */
  productId?: string;
}

const sampleLine = (title: string, unitPrice: number): SampleLine => ({
  id: crypto.randomUUID(),
  title,
  unitPrice,
  quantity: 1,
  compareAt: "",
});

const DISCOUNT_TITLE = "StackGuard";

/** Days StackGuard must have been live at checkout before we ask for a review. */
const REVIEW_AFTER_DAYS = 3;

type AdminContext = Awaited<ReturnType<typeof authenticate.admin>>;

/** Development stores can only take test charges, so billing must know. */
async function isDevelopmentStore(admin: AdminContext["admin"]): Promise<boolean> {
  const res = await admin.graphql(`
    #graphql
    query StackGuardShopPlan { shop { plan { partnerDevelopment } } }
  `);
  const { data } = await res.json();
  return !!data?.shop?.plan?.partnerDevelopment;
}

/** Name of the free plan in the Partner Dashboard (Shopify App Pricing). */
const FREE_PLAN_NAME = "free";

/**
 * The shop's StackGuard plan: Pro while any paid subscription is active
 * (trials included, and the old $19/month plan too). The free plan never
 * counts, even if Shopify records it as a $0 subscription. Development stores
 * only get test subscriptions, which may show $0, so there any plan other
 * than the free one counts.
 */
async function getPlan({ admin, billing }: AdminContext): Promise<Plan> {
  const isTest = await isDevelopmentStore(admin);
  const { appSubscriptions } = await billing.check({ isTest });
  const paid = appSubscriptions.some((subscription) => {
    if (subscription.name.trim().toLowerCase() === FREE_PLAN_NAME) return false;
    if (isTest) return true;
    return (subscription.lineItems ?? []).some(({ plan }) => {
      const pricing = plan.pricingDetails;
      return "price" in pricing && Number(pricing.price.amount) > 0;
    });
  });
  return paid ? "pro" : "free";
}

/** What in a config needs Pro, as a message for the merchant, or null. */
function freePlanProblem(config: Config): string | null {
  const { blocked } = applyPlan(config.rules as CoreRule[], config.guardrails, "free");
  if (blocked.length) {
    return `"${blocked[0].rule.name}" can't run on the free plan: ${blocked[0].reason}. Remove it or unlock Pro.`;
  }
  if (config.guardrails.maxDiscountPercentPerItem != null) {
    return "The per-item cap needs Pro. Clear it or unlock Pro.";
  }
  if (config.combineWithOthers === false) {
    return "Exclusive mode needs Pro. Turn it off or unlock Pro.";
  }
  return null;
}

async function writeConfig(
  admin: AdminContext["admin"],
  shopId: string,
  config: Config,
): Promise<{ message: string }[]> {
  const res = await admin.graphql(
    `#graphql
    mutation WriteStackGuardConfig($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) { userErrors { message } }
    }`,
    {
      variables: {
        metafields: [
          {
            namespace: "stackguard",
            key: "config",
            type: "json",
            value: JSON.stringify(config),
            ownerId: shopId,
          },
        ],
      },
    },
  );
  const { data } = await res.json();
  return data?.metafieldsSet?.userErrors ?? [];
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const ctx = await authenticate.admin(request);
  const { admin } = ctx;

  // The shop metafields are the reliable source of truth: `config` holds the
  // rules, and `discount_id` (written on activate) is our activation flag —
  // far more dependable than the eventually-consistent discount-list query.
  const cfgRes = await admin.graphql(`
    #graphql
    query StackGuardConfig {
      shop {
        id
        config: metafield(namespace: "stackguard", key: "config") { value }
        activation: metafield(namespace: "stackguard", key: "discount_id") { value }
        preview: metafield(namespace: "stackguard", key: "preview_sample") { value }
      }
    }
  `);
  const { data } = await cfgRes.json();
  const shopId: string = data.shop.id;
  let config: Config = emptyConfig;
  try {
    if (data.shop.config?.value) {
      config = JSON.parse(data.shop.config.value);
    }
  } catch {}
  const discountActive = !!data.shop.activation?.value;

  // If billing can't be checked right now, fall back to the stored plan and
  // leave the config alone, so a hiccup never strips a paying shop's rules.
  let plan: Plan = config.plan ?? "free";
  try {
    plan = await getPlan(ctx);
    // Keep the plan stored with the config in step with billing, so checkout
    // applies the right limits (e.g. right after an upgrade).
    if (data.shop.config?.value && config.plan !== plan) {
      config = { ...config, plan };
      await writeConfig(admin, shopId, config);
    }
  } catch {
    // Billing unreachable: keep the stored plan and change nothing.
  }

  let savedSample: SampleLine[] | null = null;
  try {
    if (data.shop.preview?.value) {
      savedSample = JSON.parse(data.shop.preview.value);
    }
  } catch {}

  // Function id is needed to provision the discount; not fatal if unavailable.
  let functionId: string | null = null;
  try {
    const fnRes = await admin.graphql(`
      #graphql
      query StackGuardFunctions {
        shopifyFunctions(first: 50) { nodes { id title apiType } }
      }
    `);
    const { data: fnData } = await fnRes.json();
    const fn = (fnData?.shopifyFunctions?.nodes ?? []).find(
      (n: { title: string; apiType: string }) =>
        n.title === "discount-stacking" || n.apiType?.includes("discount"),
    );
    functionId = fn?.id ?? null;
  } catch {}

  // How long StackGuard has been live at checkout, so the review request only
  // comes once a merchant has seen it working for a while.
  let liveForDays = 0;
  const discountId = data.shop.activation?.value;
  if (discountId) {
    try {
      const liveRes = await admin.graphql(
        `#graphql
        query StackGuardLiveSince($id: ID!) {
          node(id: $id) {
            ... on DiscountAutomaticNode {
              automaticDiscount { ... on DiscountAutomaticApp { startsAt } }
            }
            ... on DiscountNode {
              discount { ... on DiscountAutomaticApp { startsAt } }
            }
          }
        }`,
        { variables: { id: discountId } },
      );
      const { data: liveData } = await liveRes.json();
      const startsAt: string | undefined =
        liveData?.node?.automaticDiscount?.startsAt ?? liveData?.node?.discount?.startsAt;
      if (startsAt) liveForDays = (Date.now() - Date.parse(startsAt)) / 86_400_000;
    } catch {
      // Unknown: skip the review request this time.
    }
  }

  return {
    shopId,
    config,
    functionId,
    discountActive,
    savedSample,
    plan,
    proPriceLabel: PRO_PRICE_LABEL,
    // Shopify App Pricing's hosted plan page: upgrade, downgrade and cancel all
    // happen there, and Shopify sends the merchant back to /app afterwards.
    plansUrl: `shopify://admin/charges/${APP_HANDLE}/pricing_plans`,
    askForReview: liveForDays >= REVIEW_AFTER_DAYS,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const ctx = await authenticate.admin(request);
  const { admin } = ctx;
  const form = await request.formData();
  const intent = form.get("intent");

  // Expand picked collections into their product IDs (a snapshot), so a rule
  // can target "the whole collection" using the product-ID matching we already
  // honor at checkout.
  if (intent === "expandCollections") {
    let collectionIds: string[] = [];
    try {
      collectionIds = JSON.parse((form.get("collectionIds") as string) ?? "[]");
    } catch {}
    if (!collectionIds.length) return { expandedProductIds: [] };
    const res = await admin.graphql(
      `#graphql
      query CollectionProducts($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Collection {
            products(first: 250) { nodes { id } }
          }
        }
      }`,
      { variables: { ids: collectionIds } },
    );
    const { data } = (await res.json()) as {
      data?: { nodes?: ({ products?: { nodes?: { id: string }[] } } | null)[] };
    };
    const ids = new Set<string>();
    for (const node of data?.nodes ?? []) {
      for (const p of node?.products?.nodes ?? []) ids.add(p.id);
    }
    return { expandedProductIds: [...ids] };
  }

  // Provision the automatic discount that activates our Function at checkout.
  if (intent === "activate") {
    // Idempotent: if we've already recorded a discount, don't create another.
    const shopRes = await admin.graphql(`
      #graphql
      query StackGuardActivation {
        shop {
          id
          metafield(namespace: "stackguard", key: "discount_id") { value }
          config: metafield(namespace: "stackguard", key: "config") { value }
        }
      }
    `);
    const { data: shopData } = await shopRes.json();
    const shopGid: string = shopData.shop.id;

    let plan: Plan = "free";
    try {
      plan = await getPlan(ctx);
    } catch {
      // Billing unreachable: treat as free. The starter rule fits either plan,
      // and the next page load writes the real plan.
    }

    // A discount that emits nothing reads as "broken" to a merchant (and to App
    // Store review). If no rules are configured yet, seed a simple, universal
    // starter rule so activation ALWAYS produces a visible discount at checkout.
    // The merchant can edit or delete it once they see it working. It fits the
    // free plan, so it works whatever the shop's plan is.
    let seededRule = false;
    try {
      const rawCfg = shopData.shop.config?.value;
      const parsed = rawCfg ? (JSON.parse(rawCfg) as Config) : emptyConfig;
      if (!parsed.rules || parsed.rules.length === 0) {
        const starter: Config = {
          ...parsed,
          plan,
          rules: [
            {
              id: crypto.randomUUID(),
              name: "Starter — 10% off everything",
              priority: 1,
              scope: "line",
              type: "percentage",
              value: 10,
            },
          ],
        };
        await writeConfig(admin, shopGid, starter);
        seededRule = true;
      }
    } catch {}

    const writeFlag = (discountId: string) =>
      admin.graphql(
        `#graphql
        mutation StoreStackGuardDiscount($metafields: [MetafieldsSetInput!]!) {
          metafieldsSet(metafields: $metafields) { userErrors { message } }
        }`,
        {
          variables: {
            metafields: [
              {
                namespace: "stackguard",
                key: "discount_id",
                type: "single_line_text_field",
                value: discountId,
                ownerId: shopGid,
              },
            ],
          },
        },
      );

    if (shopData.shop.metafield?.value) {
      return { ok: true, message: "Already active — StackGuard runs at checkout." };
    }

    // Adopt an existing StackGuard discount (created before we tracked the flag)
    // rather than creating a duplicate.
    try {
      const exRes = await admin.graphql(`
        #graphql
        query StackGuardExisting {
          discountNodes(first: 50) {
            nodes {
              id
              discount { __typename ... on DiscountAutomaticApp { title } }
            }
          }
        }
      `);
      const { data: exData } = await exRes.json();
      const existing = (exData?.discountNodes?.nodes ?? []).find(
        (n: { id: string; discount?: { title?: string } }) =>
          n.discount?.title === DISCOUNT_TITLE,
      );
      if (existing) {
        await writeFlag(existing.id);
        return { ok: true, message: "Already active — StackGuard runs at checkout." };
      }
    } catch {}

    const functionId = form.get("functionId") as string;
    if (!functionId) {
      return { ok: false, message: "Couldn't find the StackGuard checkout function. Please reload the page and try again." };
    }
    // Exclusive mode (combine=false) tells Shopify to block any other discount
    // from stacking on top, so the guardrail can never be bypassed. It's Pro.
    const combine = plan !== "pro" || form.get("combine") !== "false";
    const res = await admin.graphql(
      `#graphql
      mutation ActivateStackGuard($discount: DiscountAutomaticAppInput!) {
        discountAutomaticAppCreate(automaticAppDiscount: $discount) {
          automaticAppDiscount { discountId }
          userErrors { field message }
        }
      }`,
      {
        variables: {
          discount: {
            title: DISCOUNT_TITLE,
            functionId,
            discountClasses: ["PRODUCT"],
            startsAt: new Date().toISOString(),
            combinesWith: {
              orderDiscounts: combine,
              productDiscounts: combine,
              shippingDiscounts: combine,
            },
          },
        },
      },
    );
    const json = (await res.json()) as {
      data?: { discountAutomaticAppCreate?: { automaticAppDiscount?: { discountId?: string }; userErrors?: { message: string }[] } };
      errors?: { message: string }[];
    };
    const payload = json.data?.discountAutomaticAppCreate;
    const created = payload?.automaticAppDiscount?.discountId;
    const userErrors = payload?.userErrors ?? [];
    const topErrors = json.errors ?? [];
    const ok = !!created && userErrors.length === 0 && topErrors.length === 0;
    if (!ok) {
      return {
        ok: false,
        message:
          [
            ...userErrors.map((e: { message: string }) => e.message),
            ...topErrors.map((e: { message: string }) => e.message),
          ].join(" ") || "Activation failed — no discount was created.",
      };
    }

    // Record the discount id so status is reliable and re-activating is a no-op.
    await writeFlag(created);
    return {
      ok: true,
      message: seededRule
        ? "Activated with a starter rule (10% off everything) so you can see it work at checkout — edit or replace it anytime below."
        : "Activated. StackGuard now runs at checkout.",
    };
  }

  // Stop StackGuard from running at checkout: delete its automatic discount(s)
  // and clear the activation flag.
  if (intent === "deactivate") {
    const listRes = await admin.graphql(`
      #graphql
      query StackGuardActive {
        shop { id }
        automaticDiscountNodes(first: 50) {
          nodes {
            id
            automaticDiscount { __typename ... on DiscountAutomaticApp { title } }
          }
        }
      }
    `);
    const { data: listData } = (await listRes.json()) as {
      data?: {
        shop: { id: string };
        automaticDiscountNodes?: {
          nodes?: { id: string; automaticDiscount?: { title?: string } }[];
        };
      };
    };
    const nodes = (listData?.automaticDiscountNodes?.nodes ?? []).filter(
      (n) => n.automaticDiscount?.title === DISCOUNT_TITLE,
    );
    for (const n of nodes) {
      await admin.graphql(
        `#graphql
        mutation DeleteStackGuard($id: ID!) {
          discountAutomaticDelete(id: $id) { userErrors { message } }
        }`,
        { variables: { id: n.id } },
      );
    }
    if (listData?.shop.id) {
      await admin.graphql(
        `#graphql
        mutation ClearStackGuardFlag($metafields: [MetafieldIdentifierInput!]!) {
          metafieldsDelete(metafields: $metafields) { deletedMetafields { key } }
        }`,
        {
          variables: {
            metafields: [
              { ownerId: listData.shop.id, namespace: "stackguard", key: "discount_id" },
            ],
          },
        },
      );
    }
    return { ok: true, message: "Deactivated. StackGuard no longer runs at checkout." };
  }

  const shopId = form.get("shopId") as string;
  const sampleJson = form.get("sample") as string | null;

  let config: Config;
  try {
    config = JSON.parse(form.get("config") as string) as Config;
  } catch {
    return { ok: false, message: "Couldn't read the rules to save. Please reload and try again." };
  }

  // The plan comes from billing, never from the client.
  let plan: Plan;
  try {
    plan = await getPlan(ctx);
  } catch {
    return { ok: false, message: "Couldn't confirm your plan just now. Please try saving again." };
  }
  if (plan === "free") {
    const problem = freePlanProblem(config);
    if (problem) return { ok: false, message: problem };
  }
  config = { ...config, plan };

  const metafields = [
    {
      namespace: "stackguard",
      key: "config",
      type: "json",
      value: JSON.stringify(config),
      ownerId: shopId,
    },
    // The preview's sample cart, so a linked product survives reloads.
    ...(sampleJson
      ? [
          {
            namespace: "stackguard",
            key: "preview_sample",
            type: "json",
            value: sampleJson,
            ownerId: shopId,
          },
        ]
      : []),
  ];

  const res = await admin.graphql(
    `#graphql
    mutation SaveStackGuardConfig($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id }
        userErrors { field message }
      }
    }`,
    { variables: { metafields } },
  );

  const { data } = await res.json();
  const errors = data.metafieldsSet?.userErrors ?? [];

  // If StackGuard is already live, keep its checkout combine setting in sync
  // with the just-saved toggle — so flipping Exclusive on/off takes effect on
  // Save without re-activating. Guarded so it can never fail the save itself.
  if (errors.length === 0) {
    try {
      const combine = config.combineWithOthers !== false;
      const idRes = await admin.graphql(`
        #graphql
        query StackGuardDiscountId {
          shop { metafield(namespace: "stackguard", key: "discount_id") { value } }
        }
      `);
      const { data: idData } = await idRes.json();
      const discountId: string | undefined = idData?.shop?.metafield?.value;
      if (discountId) {
        await admin.graphql(
          `#graphql
          mutation SyncStackGuardCombines($id: ID!, $discount: DiscountAutomaticAppInput!) {
            discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) {
              userErrors { message }
            }
          }`,
          {
            variables: {
              id: discountId,
              discount: {
                combinesWith: {
                  orderDiscounts: combine,
                  productDiscounts: combine,
                  shippingDiscounts: combine,
                },
              },
            },
          },
        );
      }
    } catch {}
  }

  return {
    ok: errors.length === 0,
    saved: errors.length === 0,
    message:
      errors.length === 0
        ? "Rules saved."
        : errors.map((e: { message: string }) => e.message).join(" "),
  };
};

const blankRule = (): Omit<Rule, "id"> => ({
  name: "",
  priority: 1,
  scope: "line",
  type: "percentage",
  value: 10,
  exclusive: false,
  excludeOnSaleItems: false,
  filter: {},
});

/** Short human description of a rule's discount, for the rules list. */
function describeRule(rule: Rule): string {
  switch (rule.type) {
    case "percentage":
      return `${rule.value}% off`;
    case "fixed":
      return `$${rule.value} off`;
    case "buyXgetY":
      return `buy ${rule.buy ?? 0} get ${rule.get ?? 0} free`;
    case "buyXgetYCheapest":
      return `buy ${rule.buy ?? 0} get ${rule.get ?? 0} (cheapest free)`;
    case "buyAgetB":
      return `buy ${rule.buy ?? 0} of A → ${rule.get ?? 0}× B at ${rule.value ?? 100}% off`;
    case "anyNforX":
      return `any ${rule.bundleSize ?? 0} for $${rule.bundlePrice ?? 0}`;
    case "tiered":
      return (rule.tiers ?? [])
        .map((t) => `${t.min}+ → ${t.percent}%`)
        .join(", ") || "volume break";
    default:
      return "";
  }
}

const targetCount = (r: { filter?: RuleFilter }) => r.filter?.productIds?.length ?? 0;

export default function RulesPage() {
  const {
    shopId,
    config,
    functionId,
    discountActive,
    savedSample,
    plan,
    proPriceLabel,
    plansUrl,
    askForReview,
  } = useLoaderData<typeof loader>();
  const isFree = plan === "free";
  const proTag = isFree ? " (Pro)" : "";
  const actionData = useActionData<typeof action>();
  const shopify = useAppBridge();
  const nav = useNavigation();
  const submit = useSubmit();

  const [rules, setRules] = useState<Rule[]>(config.rules ?? []);
  const [maxPct, setMaxPct] = useState<string>(
    config.guardrails?.maxTotalDiscountPercent?.toString() ?? "",
  );
  const [maxPerItem, setMaxPerItem] = useState<string>(
    config.guardrails?.maxDiscountPercentPerItem?.toString() ?? "",
  );
  // Default to combining (today's behavior) unless explicitly set to exclusive.
  const [combineWithOthers, setCombineWithOthers] = useState<boolean>(
    config.combineWithOthers !== false,
  );
  const [showAdd, setShowAdd] = useState(false);
  const [draft, setDraft] = useState(blankRule());
  const [editingId, setEditingId] = useState<string | null>(null);

  // The sample cart persists in a shop metafield (written on Save), so a linked
  // product survives reloads — localStorage isn't reliable in the embedded iframe.
  const [sample, setSample] = useState<SampleLine[]>(
    savedSample ?? [sampleLine("Winter Jacket", 100), sampleLine("Wool Scarf", 40)],
  );
  // A code "entered" in the preview, to test code-gated rules through the engine.
  const [previewCode, setPreviewCode] = useState("");

  const saving = nav.state === "submitting";

  // Ask for a review right after a successful save, once StackGuard has been
  // live for a few days. Shopify decides whether the modal actually shows (at
  // most once per 60 days, never twice for the same merchant), so a declined
  // request is silent. Never wire this to a button: it may not show.
  const reviewAsked = useRef(false);
  useEffect(() => {
    if (!askForReview || reviewAsked.current) return;
    if (!actionData || !("saved" in actionData) || !actionData.saved) return;
    reviewAsked.current = true;
    shopify.reviews.request().catch(() => {});
  }, [actionData, askForReview, shopify]);

  // Live "why this price" preview — runs the SAME engine the checkout Function uses.
  const preview = useMemo(() => {
    const lines: CoreLineItem[] = sample.map((s) => ({
      id: s.id,
      title: s.title || "Item",
      quantity: Math.max(1, Number(s.quantity) || 1),
      unitPrice: Number(s.unitPrice) || 0,
      compareAtPrice: s.compareAt !== "" ? Number(s.compareAt) : null,
      productId: s.productId,
      collections: [],
      productTags: [],
    }));
    const cart: CoreCart = {
      lines,
      customerTags: [],
      enteredCodes: previewCode.trim() ? [previewCode.trim()] : [],
    };
    // Same plan limits as checkout, so the preview never promises more.
    const limited = applyPlan(rules as CoreRule[], buildGuardrails(), plan);
    return evaluate(cart, limited.rules, limited.guardrails);
  }, [sample, rules, maxPct, maxPerItem, previewCode, plan]);

  // Rules the plan switches off (e.g. kept from before a refund), with why.
  const blocked = useMemo(
    () => applyPlan(rules as CoreRule[], {}, plan).blocked,
    [rules, plan],
  );
  const blockedReason = new Map(blocked.map((b) => [b.rule.id, b.reason]));
  const atFreeLimit = isFree && rules.length >= FREE_RULE_LIMIT;

  function buildGuardrails(): Config["guardrails"] {
    const g: Config["guardrails"] = {};
    if (maxPct !== "") g.maxTotalDiscountPercent = Number(maxPct);
    if (maxPerItem !== "") g.maxDiscountPercentPerItem = Number(maxPerItem);
    return g;
  }

  function save() {
    const payload: Config = {
      rules,
      guardrails: buildGuardrails(),
      combineWithOthers,
    };
    submit(
      {
        intent: "save",
        shopId,
        config: JSON.stringify(payload),
        sample: JSON.stringify(sample),
      },
      { method: "POST" },
    );
  }

  function activate() {
    submit(
      {
        intent: "activate",
        functionId: functionId ?? "",
        combine: String(combineWithOthers),
      },
      { method: "POST" },
    );
  }
  // Open the plan page in the admin's top frame. App Bridge resolves the
  // shopify://admin URL; a server redirect from an action ends in a raw 401.
  function openPlans() {
    window.open(plansUrl, "_top");
  }
  const [confirmOff, setConfirmOff] = useState(false);
  function deactivate() {
    setConfirmOff(false);
    submit({ intent: "deactivate" }, { method: "POST" });
  }

  function saveRule() {
    if (!draft.name.trim()) return;
    if (!editingId && atFreeLimit) return;
    setRules((prev) => {
      const next = editingId
        ? prev.map((r) => (r.id === editingId ? { ...draft, id: editingId } : r))
        : [...prev, { ...draft, id: crypto.randomUUID() } as Rule];
      return next.sort((a, b) => a.priority - b.priority);
    });
    setDraft(blankRule());
    setEditingId(null);
    setShowAdd(false);
  }

  function startEdit(rule: Rule) {
    setDraft({ ...rule });
    setEditingId(rule.id);
    setShowAdd(true);
  }

  function cancelEdit() {
    setDraft(blankRule());
    setEditingId(null);
    setShowAdd(false);
  }

  function startAdd() {
    setDraft(blankRule());
    setEditingId(null);
    setShowAdd(true);
  }

  function removeRule(id: string) {
    setRules((prev) => prev.filter((r) => r.id !== id));
  }

  // Open Shopify's product picker and store the chosen product IDs on the draft.
  async function chooseProducts() {
    const selection = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      selectionIds: (draft.filter?.productIds ?? []).map((id) => ({ id })),
    });
    if (!selection) return; // cancelled
    const ids = selection.map((p: { id: string }) => p.id);
    setDraft((d) => ({ ...d, filter: { ...d.filter, productIds: ids } }));
  }

  // Picking a collection expands (server-side) to its product IDs, which get
  // merged into the rule's targets — a snapshot of the collection's products.
  const expandFetcher = useFetcher<{ expandedProductIds?: string[] }>();
  const lastExpansion = useRef<unknown>(null);
  async function chooseCollection() {
    const selection = await shopify.resourcePicker({
      type: "collection",
      multiple: true,
    });
    if (!selection || !selection.length) return;
    const ids = selection.map((c: { id: string }) => c.id);
    expandFetcher.submit(
      { intent: "expandCollections", collectionIds: JSON.stringify(ids) },
      { method: "POST" },
    );
  }
  useEffect(() => {
    if (
      expandFetcher.state === "idle" &&
      expandFetcher.data &&
      expandFetcher.data !== lastExpansion.current
    ) {
      lastExpansion.current = expandFetcher.data;
      const ids = expandFetcher.data.expandedProductIds ?? [];
      if (ids.length) {
        setDraft((d) => ({
          ...d,
          filter: {
            ...d.filter,
            productIds: Array.from(
              new Set([...(d.filter?.productIds ?? []), ...ids]),
            ),
          },
        }));
      }
    }
  }, [expandFetcher.state, expandFetcher.data]);

  function clearTargeting() {
    setDraft((d) => ({ ...d, filter: { ...d.filter, productIds: [] } }));
  }

  // Trigger products (A) for buy-A-get-B — the reward (B) is the rule targeting.
  async function chooseTriggerProducts() {
    const selection = await shopify.resourcePicker({
      type: "product",
      multiple: true,
      selectionIds: (draft.buyProductIds ?? []).map((id) => ({ id })),
    });
    if (!selection) return;
    setDraft((d) => ({
      ...d,
      buyProductIds: selection.map((p: { id: string }) => p.id),
    }));
  }

  function updateSample(id: string, patch: Partial<SampleLine>) {
    setSample((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  }
  function addSampleLine() {
    setSample((prev) => [...prev, sampleLine("New item", 50)]);
  }
  // Link a sample row to a real product so product-targeted rules can match it.
  async function linkSampleProduct(id: string) {
    const selection = await shopify.resourcePicker({ type: "product", multiple: false });
    if (!selection || !selection.length) return;
    const p = selection[0] as {
      id: string;
      title?: string;
      variants?: { price?: string }[];
    };
    const price = p.variants?.[0]?.price;
    updateSample(id, {
      productId: p.id,
      title: p.title ?? "Product",
      ...(price != null ? { unitPrice: Number(price) } : {}),
    });
  }

  function removeSampleLine(id: string) {
    setSample((prev) => prev.filter((s) => s.id !== id));
  }

  const money = (n: number) => `$${n.toFixed(2)}`;

  return (
    <s-page heading="StackGuard — Discount Rules">
      <s-button slot="primary-action" onClick={save}>
        {saving ? "Saving…" : "Save rules"}
      </s-button>

      {actionData && !saving && (
        <s-banner tone={actionData.ok ? "success" : "critical"}>
          {actionData.message}
        </s-banner>
      )}

      {/* Plan */}
      <s-section heading="Your plan">
        {isFree ? (
          <>
            <s-paragraph>
              <strong>Free</strong> — up to {FREE_RULE_LIMIT} percentage or
              fixed-amount rules, the cart-wide margin cap, and the “why this
              price” preview.
            </s-paragraph>
            <s-paragraph>
              <strong>Pro</strong> adds BOGO, bundles, volume tiers, buy A get B,
              the per-item cap, code-gated rules, Exclusive mode and unlimited
              rules. Change or cancel anytime.
            </s-paragraph>
            <div style={{ marginTop: 12 }}>
              <s-button variant="primary" onClick={openPlans} disabled={saving}>
                {saving ? "Working…" : `Upgrade to Pro — ${proPriceLabel}`}
              </s-button>
            </div>
          </>
        ) : (
          <>
            <s-paragraph>
              ✅ <strong>Pro</strong> — everything is unlocked.
            </s-paragraph>
            <div style={{ marginTop: 12 }}>
              <s-button variant="tertiary" onClick={openPlans} disabled={saving}>
                Change or cancel plan
              </s-button>
            </div>
          </>
        )}
      </s-section>

      {/* Activation */}
      <s-section heading="Checkout status">
        {discountActive ? (
          <>
            <s-paragraph>
              ✅ <strong>Active</strong> — StackGuard is running at checkout. Saved
              rules apply to live carts.
            </s-paragraph>
            <div style={{ marginTop: 12 }}>
              {confirmOff ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 14 }}>
                    Stop StackGuard from running at checkout?
                  </span>
                  <s-button variant="primary" tone="critical" onClick={deactivate}>
                    {saving ? "Working…" : "Yes, deactivate"}
                  </s-button>
                  <s-button variant="tertiary" onClick={() => setConfirmOff(false)}>
                    Cancel
                  </s-button>
                </div>
              ) : (
                <s-button variant="tertiary" onClick={() => setConfirmOff(true)}>
                  Deactivate
                </s-button>
              )}
            </div>
          </>
        ) : (
          <>
            <s-paragraph>
              Not active yet. Click below to create the automatic discount that
              runs the StackGuard engine at checkout. If you haven&apos;t added any
              rules yet, we&apos;ll start you with a simple 10%-off-everything rule
              so you can see it working right away — edit or replace it anytime.
            </s-paragraph>
            <div style={{ marginTop: 12 }}>
              <s-button onClick={activate} disabled={!functionId || saving}>
                {saving ? "Working…" : "Activate at checkout"}
              </s-button>
              {!functionId && (
                <s-paragraph>
                  <small style={{ color: "#a14d00" }}>
                    Setting up the checkout function — please reload the page in a
                    moment.
                  </small>
                </s-paragraph>
              )}
            </div>
          </>
        )}
      </s-section>

      {/* Discount stacking — Exclusive vs. combine */}
      <s-section heading="Discount stacking">
        <label style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
          <input
            type="checkbox"
            checked={!combineWithOthers}
            onChange={(e) => setCombineWithOthers(!e.target.checked)}
            // Free shops can still switch it off (e.g. after a refund).
            disabled={isFree && combineWithOthers}
            style={{ marginTop: 3 }}
          />
          <span>
            <strong>Exclusive mode{proTag}</strong> — don’t let any other discount stack
            on top of StackGuard.
            <span style={{ display: "block", color: "#666", fontSize: 13, marginTop: 2 }}>
              Shopify enforces this at checkout, so your guardrail can never be
              bypassed by a discount StackGuard doesn’t compute. Takes effect on
              Save (or when you activate).
            </span>
          </span>
        </label>

        {combineWithOthers && (
          <s-banner tone="warning">
            StackGuard is set to <strong>combine</strong> with other discounts.
            Any other active discount or code can stack on top and push a cart
            past your guardrail — StackGuard can’t cap discounts it doesn’t
            compute. {isFree ? "Unlock Pro and turn on Exclusive mode" : "Turn on Exclusive mode above"},
            or deactivate those other discounts, to keep the cap airtight.
          </s-banner>
        )}
      </s-section>

      {/* Guardrails */}
      <s-section heading="Guardrail">
        <s-paragraph>
          Hard caps that protect your margin. Leave a field blank to skip it.
        </s-paragraph>
        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8 }}>
          <label htmlFor="maxPct" style={{ fontWeight: 500, width: 200 }}>
            Max total discount %{" "}
            <span style={{ color: "#888", fontWeight: 400 }}>(whole cart)</span>
          </label>
          <input
            id="maxPct"
            type="number"
            min={0}
            max={100}
            value={maxPct}
            onChange={(e) => setMaxPct(e.target.value)}
            placeholder="No cap"
            style={{ width: 90, padding: "4px 8px", borderRadius: 6, border: "1px solid #ccc" }}
          />
        </div>
        <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 8 }}>
          <label htmlFor="maxPerItem" style={{ fontWeight: 500, width: 200 }}>
            Max discount % per item{proTag}{" "}
            <span style={{ color: "#888", fontWeight: 400 }}>(each product)</span>
          </label>
          <input
            id="maxPerItem"
            type="number"
            min={0}
            max={100}
            value={maxPerItem}
            onChange={(e) => setMaxPerItem(e.target.value)}
            // Free shops can still clear a cap set before (e.g. after a refund).
            disabled={isFree && maxPerItem === ""}
            placeholder="No cap"
            style={{ width: 90, padding: "4px 8px", borderRadius: 6, border: "1px solid #ccc" }}
          />
        </div>
      </s-section>

      {/* Rules list */}
      <s-section heading={`Rules (${rules.length})`}>
        {rules.length === 0 && !showAdd && (
          <s-paragraph>
            No rules yet. Click "Add rule" to create your first discount rule.
          </s-paragraph>
        )}

        {rules.map((rule) => (
          <div
            key={rule.id}
            style={{
              display: "flex",
              alignItems: "center",
              padding: "10px 0",
              borderBottom: "1px solid #e4e4e4",
              gap: 12,
            }}
          >
            <div
              style={{
                width: 28,
                height: 28,
                borderRadius: "50%",
                background: "#f0f0f0",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                fontSize: 13,
                flexShrink: 0,
              }}
            >
              {rule.priority}
            </div>
            <div style={{ flex: 1 }}>
              <span style={{ fontWeight: 600 }}>{rule.name}</span>
              <span style={{ marginLeft: 10, color: "#666", fontSize: 13 }}>
                {rule.scope === "line" ? "Per line" : "Order"} ·{" "}
                {describeRule(rule)}
                {rule.exclusive ? " · exclusive" : ""}
                {rule.excludeOnSaleItems ? " · skips sale items" : ""}
                {rule.conditions?.requiresCode
                  ? ` · code: ${rule.conditions.requiresCode}`
                  : ""}
                {targetCount(rule) > 0
                  ? ` · ${targetCount(rule)} product${targetCount(rule) === 1 ? "" : "s"}`
                  : " · all products"}
              </span>
              {blockedReason.has(rule.id) && (
                <span style={blockedBadge}>
                  Not running: {blockedReason.get(rule.id)}
                </span>
              )}
            </div>
            <s-button variant="tertiary" onClick={() => startEdit(rule)}>
              Edit
            </s-button>
            <s-button variant="tertiary" onClick={() => removeRule(rule.id)}>
              Remove
            </s-button>
          </div>
        ))}

        {/* Add rule form */}
        {showAdd ? (
          <div
            style={{
              marginTop: 16,
              padding: 16,
              border: "1px solid #ddd",
              borderRadius: 8,
              display: "grid",
              gap: 12,
            }}
          >
            <strong style={{ fontSize: 15 }}>
              {editingId ? "Edit rule" : "New rule"}
            </strong>

            <label style={labelStyle}>
              Name
              <input
                style={inputStyle}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. 20% summer sale"
              />
            </label>

            <label style={labelStyle}>
              Priority <span style={{ color: "#888", fontWeight: 400 }}>(lower runs first)</span>
              <input
                style={{ ...inputStyle, width: 80 }}
                type="number"
                min={1}
                value={draft.priority}
                onChange={(e) => setDraft({ ...draft, priority: Number(e.target.value) })}
              />
            </label>

            <div style={{ display: "flex", gap: 16 }}>
              <label style={labelStyle}>
                Scope
                <select
                  style={inputStyle}
                  value={draft.scope}
                  onChange={(e) => setDraft({ ...draft, scope: e.target.value as Scope })}
                >
                  <option value="line">Per line item</option>
                  <option value="order">Whole order</option>
                </select>
              </label>

              <label style={labelStyle}>
                Type
                <select
                  style={inputStyle}
                  value={draft.type}
                  onChange={(e) => {
                    const type = e.target.value as DiscountType;
                    const usesBuyGet =
                      type === "buyXgetY" ||
                      type === "buyXgetYCheapest" ||
                      type === "buyAgetB";
                    setDraft((d) => ({
                      ...d,
                      type,
                      buy: usesBuyGet ? (d.buy ?? 2) : d.buy,
                      get: usesBuyGet ? (d.get ?? 1) : d.get,
                      value: type === "buyAgetB" ? 100 : d.value,
                      bundleSize:
                        type === "anyNforX" ? (d.bundleSize ?? 3) : d.bundleSize,
                      bundlePrice:
                        type === "anyNforX" ? (d.bundlePrice ?? 0) : d.bundlePrice,
                      tiers:
                        type === "tiered"
                          ? (d.tiers ?? [{ min: 3, percent: 10 }])
                          : d.tiers,
                    }));
                  }}
                >
                  <option value="percentage">Percentage (%)</option>
                  <option value="fixed">Fixed amount ($)</option>
                  <option value="buyXgetY" disabled={isFree}>
                    Buy X get Y free (same item){proTag}
                  </option>
                  <option value="buyXgetYCheapest" disabled={isFree}>
                    Buy X get Y free (cheapest){proTag}
                  </option>
                  <option value="buyAgetB" disabled={isFree}>
                    Buy A, get B{proTag}
                  </option>
                  <option value="anyNforX" disabled={isFree}>
                    Any N for $X{proTag}
                  </option>
                  <option value="tiered" disabled={isFree}>
                    Volume / tiered{proTag}
                  </option>
                </select>
              </label>

              {(draft.type === "percentage" || draft.type === "fixed") && (
                <label style={labelStyle}>
                  Value
                  <input
                    style={{ ...inputStyle, width: 80 }}
                    type="number"
                    min={0}
                    value={draft.value}
                    onChange={(e) => setDraft({ ...draft, value: Number(e.target.value) })}
                  />
                </label>
              )}

              {(draft.type === "buyXgetY" ||
                draft.type === "buyXgetYCheapest" ||
                draft.type === "buyAgetB") && (
                <>
                  <label style={labelStyle}>
                    Buy
                    <input
                      style={{ ...inputStyle, width: 70 }}
                      type="number"
                      min={1}
                      value={draft.buy ?? 2}
                      onChange={(e) => setDraft({ ...draft, buy: Number(e.target.value) })}
                    />
                  </label>
                  <label style={labelStyle}>
                    {draft.type === "buyAgetB" ? "Get" : "Get free"}
                    <input
                      style={{ ...inputStyle, width: 70 }}
                      type="number"
                      min={1}
                      value={draft.get ?? 1}
                      onChange={(e) => setDraft({ ...draft, get: Number(e.target.value) })}
                    />
                  </label>
                  {draft.type === "buyAgetB" && (
                    <label style={labelStyle}>
                      % off B
                      <input
                        style={{ ...inputStyle, width: 70 }}
                        type="number"
                        min={0}
                        max={100}
                        value={draft.value}
                        onChange={(e) => setDraft({ ...draft, value: Number(e.target.value) })}
                      />
                    </label>
                  )}
                </>
              )}

              {draft.type === "anyNforX" && (
                <>
                  <label style={labelStyle}>
                    Quantity (N)
                    <input
                      style={{ ...inputStyle, width: 80 }}
                      type="number"
                      min={2}
                      value={draft.bundleSize ?? 3}
                      onChange={(e) => setDraft({ ...draft, bundleSize: Number(e.target.value) })}
                    />
                  </label>
                  <label style={labelStyle}>
                    For $ (X)
                    <input
                      style={{ ...inputStyle, width: 90 }}
                      type="number"
                      min={0}
                      value={draft.bundlePrice ?? 0}
                      onChange={(e) => setDraft({ ...draft, bundlePrice: Number(e.target.value) })}
                    />
                  </label>
                </>
              )}
            </div>

            {(draft.type === "buyXgetY" ||
              draft.type === "buyXgetYCheapest") && (
              <s-paragraph>
                <small style={{ color: "#666" }}>
                  For every {(draft.buy ?? 2) + (draft.get ?? 1)} matching items,{" "}
                  {draft.get ?? 1}{" "}
                  {draft.type === "buyXgetYCheapest"
                    ? "of the cheapest come free (across the targeted products)."
                    : "of the same item come free."}
                </small>
              </s-paragraph>
            )}

            {draft.type === "anyNforX" && (
              <s-paragraph>
                <small style={{ color: "#666" }}>
                  Any {draft.bundleSize ?? 3} of the targeted products for $
                  {draft.bundlePrice ?? 0} total.
                </small>
              </s-paragraph>
            )}

            {draft.type === "buyAgetB" && (
              <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
                <span style={{ fontSize: 13, color: "#666" }}>
                  Customer must buy {draft.buy ?? 2} of the <strong>trigger</strong>{" "}
                  product(s) below; they then get {draft.get ?? 1} of the{" "}
                  <strong>reward</strong> product(s) (set in “Applies to”) at{" "}
                  {draft.value}% off.
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ fontSize: 14 }}>
                    Trigger (A):{" "}
                    {(draft.buyProductIds?.length ?? 0) === 0
                      ? "none chosen"
                      : `${draft.buyProductIds!.length} product${draft.buyProductIds!.length === 1 ? "" : "s"}`}
                  </span>
                  <s-button variant="tertiary" onClick={chooseTriggerProducts}>
                    Choose trigger products
                  </s-button>
                </div>
              </div>
            )}

            {draft.type === "tiered" && (
              <TierEditor
                tiers={draft.tiers ?? [{ min: 3, percent: 10 }]}
                unit={draft.scope === "order" ? "spend" : "quantity"}
                onChange={(tiers) => setDraft({ ...draft, tiers })}
              />
            )}

            <div style={{ display: "flex", gap: 20 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={!!draft.exclusive}
                  onChange={(e) => setDraft({ ...draft, exclusive: e.target.checked })}
                />
                Exclusive (blocks other discounts on same target)
              </label>

              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={!!draft.excludeOnSaleItems}
                  onChange={(e) => setDraft({ ...draft, excludeOnSaleItems: e.target.checked })}
                />
                Skip items already on sale
              </label>
            </div>

            {/* Code gate — the rule only fires when the buyer enters this code */}
            <label style={labelStyle}>
              Requires code{proTag}{" "}
              <span style={{ color: "#888", fontWeight: 400 }}>
                (optional — leave blank for an always-on rule)
              </span>
              <input
                style={{ ...inputStyle, width: 220, textTransform: "uppercase" }}
                value={draft.conditions?.requiresCode ?? ""}
                // Free shops can still clear a code set before (e.g. after a refund).
                disabled={isFree && !draft.conditions?.requiresCode}
                placeholder="e.g. SUMMER20"
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    conditions: {
                      ...draft.conditions,
                      requiresCode: e.target.value || undefined,
                    },
                  })
                }
              />
            </label>

            {/* Product targeting */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ fontWeight: 500, fontSize: 14 }}>Applies to</span>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 14 }}>
                  {targetCount(draft) === 0
                    ? "All products"
                    : `${targetCount(draft)} selected product${targetCount(draft) === 1 ? "" : "s"}`}
                </span>
                <s-button variant="tertiary" onClick={chooseProducts}>
                  Choose products
                </s-button>
                <s-button
                  variant="tertiary"
                  onClick={chooseCollection}
                  disabled={expandFetcher.state !== "idle"}
                >
                  {expandFetcher.state !== "idle" ? "Adding…" : "Add a collection"}
                </s-button>
                {targetCount(draft) > 0 && (
                  <s-button variant="tertiary" onClick={clearTargeting}>
                    Reset to all
                  </s-button>
                )}
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <s-button onClick={saveRule}>
                {editingId ? "Save changes" : "Add"}
              </s-button>
              <s-button variant="tertiary" onClick={cancelEdit}>
                Cancel
              </s-button>
            </div>
          </div>
        ) : (
          <div style={{ marginTop: 12 }}>
            <s-button onClick={startAdd} disabled={atFreeLimit}>
              Add rule
            </s-button>
            {atFreeLimit && (
              <s-paragraph>
                <small style={{ color: "#666" }}>
                  The free plan runs up to {FREE_RULE_LIMIT} rules. Unlock Pro
                  above for unlimited rules.
                </small>
              </s-paragraph>
            )}
          </div>
        )}
      </s-section>

      {/* Live preview — "why this price" */}
      <s-section heading="Preview — why this price">
        <s-paragraph>
          Build a sample cart and see exactly what each customer would pay, and
          which rule made each discount. This runs the same engine as checkout.
          To preview a rule that targets specific products, use “Link product” to
          attach a real product to a row.
        </s-paragraph>

        {/* Sample cart editor — each field is labelled inline so it is always
            clear which input is which (no header-to-input alignment to trust). */}
        <div style={{ marginTop: 12, display: "grid", gap: 12 }}>
          {sample.map((s) => (
            <div
              key={s.id}
              style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}
            >
              <label style={{ ...fieldLabel, flex: 1, minWidth: 200 }}>
                Product
                <input
                  style={{ ...inputStyle, width: "100%" }}
                  value={s.title}
                  onChange={(e) => updateSample(s.id, { title: e.target.value })}
                />
              </label>
              <label style={fieldLabel}>
                Price ($)
                <input
                  style={{ ...inputStyle, width: 90 }}
                  type="number"
                  min={0}
                  value={s.unitPrice}
                  onChange={(e) => updateSample(s.id, { unitPrice: Number(e.target.value) })}
                />
              </label>
              <label style={fieldLabel}>
                Qty
                <input
                  style={{ ...inputStyle, width: 70 }}
                  type="number"
                  min={1}
                  value={s.quantity}
                  onChange={(e) => updateSample(s.id, { quantity: Number(e.target.value) })}
                />
              </label>
              <label style={fieldLabel}>
                Compare-at ($)
                <input
                  style={{ ...inputStyle, width: 110 }}
                  type="number"
                  min={0}
                  value={s.compareAt}
                  placeholder="—"
                  onChange={(e) => updateSample(s.id, { compareAt: e.target.value })}
                />
              </label>
              <s-button variant="tertiary" onClick={() => linkSampleProduct(s.id)}>
                {s.productId ? "✓ linked" : "Link product"}
              </s-button>
              <s-button variant="tertiary" onClick={() => removeSampleLine(s.id)}>
                Remove
              </s-button>
            </div>
          ))}
          <div>
            <s-button variant="tertiary" onClick={addSampleLine}>
              Add sample item
            </s-button>
          </div>
        </div>

        {/* Simulate a discount code, to test code-gated rules */}
        <div style={{ marginTop: 12, display: "flex", alignItems: "center", gap: 8 }}>
          <label htmlFor="previewCode" style={{ fontWeight: 500, fontSize: 14 }}>
            Discount code entered
          </label>
          <input
            id="previewCode"
            value={previewCode}
            placeholder="none"
            onChange={(e) => setPreviewCode(e.target.value)}
            style={{ ...inputStyle, width: 180, textTransform: "uppercase" }}
          />
          <span style={{ color: "#888", fontSize: 13 }}>
            Rules that require a code only apply when it matches.
          </span>
        </div>

        {/* Result summary */}
        <div
          style={{
            marginTop: 20,
            padding: 16,
            borderRadius: 8,
            background: "#f6f6f7",
            display: "flex",
            gap: 28,
            flexWrap: "wrap",
            alignItems: "baseline",
          }}
        >
          <Metric label="Original" value={money(preview.originalSubtotal)} />
          <Metric label="Discount" value={`– ${money(preview.totalDiscount)}`} />
          <Metric
            label="They pay"
            value={money(preview.finalSubtotal)}
            strong
          />
          <Metric label="Effective off" value={`${preview.effectivePercentOff}%`} />
          {preview.capApplied && (
            <span
              style={{
                padding: "2px 10px",
                borderRadius: 12,
                background: "#ffe9d6",
                color: "#a14d00",
                fontWeight: 600,
                fontSize: 13,
              }}
            >
              ⚠ Guardrail cap applied
            </span>
          )}
        </div>

        {/* Per-line breakdown */}
        <div style={{ marginTop: 16 }}>
          {preview.lines.map((l, i) => (
            <div
              key={i}
              style={{
                display: "flex",
                justifyContent: "space-between",
                padding: "6px 0",
                borderBottom: "1px solid #eee",
              }}
            >
              <span>{l.title}</span>
              <span>
                {l.now < l.was ? (
                  <>
                    <span style={{ textDecoration: "line-through", color: "#999", marginRight: 8 }}>
                      {money(l.was)}
                    </span>
                    <span style={{ fontWeight: 600 }}>{money(l.now)}</span>
                  </>
                ) : (
                  <span>{money(l.was)}</span>
                )}
              </span>
            </div>
          ))}
        </div>

        {/* The trace — the differentiator */}
        <div style={{ marginTop: 20 }}>
          <strong style={{ fontSize: 14 }}>Decision trace</strong>
          <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
            {preview.trace.length === 0 && blocked.length === 0 && (
              <span style={{ color: "#666", fontSize: 13 }}>
                No rules evaluated yet — add a rule above.
              </span>
            )}
            {preview.trace.map((t, i) => (
              <div key={i} style={{ display: "flex", gap: 8, fontSize: 13, alignItems: "baseline" }}>
                <span style={{ flexShrink: 0 }}>{t.applied ? "✅" : "⊘"}</span>
                <span style={{ fontWeight: 600, flexShrink: 0 }}>{t.rule}</span>
                <span style={{ color: "#555" }}>
                  {t.applied
                    ? `${t.target ? `→ ${t.target}` : ""}${t.discount != null ? ` (− ${money(t.discount)})` : ""}${t.reason ? ` — ${t.reason}` : ""}`
                    : `skipped${t.reason ? ` — ${t.reason}` : ""}`}
                </span>
              </div>
            ))}
            {blocked.map((b) => (
              <div key={b.rule.id} style={{ display: "flex", gap: 8, fontSize: 13, alignItems: "baseline" }}>
                <span style={{ flexShrink: 0 }}>⊘</span>
                <span style={{ fontWeight: 600, flexShrink: 0 }}>{b.rule.name}</span>
                <span style={{ color: "#555" }}>not running — {b.reason}</span>
              </div>
            ))}
          </div>
        </div>
      </s-section>
    </s-page>
  );
}

function TierEditor({
  tiers,
  unit,
  onChange,
}: {
  tiers: DiscountTier[];
  unit: string;
  onChange: (tiers: DiscountTier[]) => void;
}) {
  const update = (i: number, patch: Partial<DiscountTier>) =>
    onChange(tiers.map((t, idx) => (idx === i ? { ...t, ...patch } : t)));
  return (
    <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
      <span style={{ fontSize: 13, color: "#666" }}>
        At each {unit} threshold or above, apply the % off (highest tier wins).
      </span>
      {tiers.map((t, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 13, width: 64 }}>{unit} ≥</span>
          <input
            style={{ ...inputStyle, width: 80 }}
            type="number"
            min={0}
            value={t.min}
            onChange={(e) => update(i, { min: Number(e.target.value) })}
          />
          <span style={{ fontSize: 13 }}>→</span>
          <input
            style={{ ...inputStyle, width: 70 }}
            type="number"
            min={0}
            max={100}
            value={t.percent}
            onChange={(e) => update(i, { percent: Number(e.target.value) })}
          />
          <span style={{ fontSize: 13 }}>% off</span>
          <s-button
            variant="tertiary"
            onClick={() => onChange(tiers.filter((_, idx) => idx !== i))}
          >
            Remove
          </s-button>
        </div>
      ))}
      <div>
        <s-button
          variant="tertiary"
          onClick={() => onChange([...tiers, { min: 0, percent: 0 }])}
        >
          Add tier
        </s-button>
      </div>
    </div>
  );
}

function Metric({
  label,
  value,
  strong,
}: {
  label: string;
  value: string;
  strong?: boolean;
}) {
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 12, color: "#666" }}>{label}</span>
      <span style={{ fontSize: strong ? 20 : 16, fontWeight: strong ? 700 : 500 }}>
        {value}
      </span>
    </span>
  );
}

const blockedBadge: React.CSSProperties = {
  display: "inline-block",
  marginLeft: 10,
  padding: "1px 8px",
  borderRadius: 10,
  background: "#fff1d6",
  color: "#7a5300",
  fontSize: 12,
};

const labelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 4,
  fontWeight: 500,
  fontSize: 14,
};

const inputStyle: React.CSSProperties = {
  padding: "5px 8px",
  borderRadius: 6,
  border: "1px solid #ccc",
  fontSize: 14,
};

// Small label sitting directly above its own input (sample cart rows).
const fieldLabel: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 3,
  fontSize: 12,
  fontWeight: 600,
  color: "#666",
};
