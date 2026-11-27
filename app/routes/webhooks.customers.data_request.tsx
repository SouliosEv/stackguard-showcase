import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

// GDPR: a store customer requested the data you hold about them.
// StackGuard stores NO customer personal data — only shop-level discount
// config (in shop metafields) and offline session tokens keyed by shop. So
// there is nothing to return. We verify the webhook and acknowledge it.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} for ${shop} — no customer data stored.`);
  return new Response();
};
