import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

// GDPR: sent ~48h after a store uninstalls, asking us to erase that shop's
// data. We delete the shop's offline sessions (the only shop data we persist;
// the discount config lives in Shopify-owned shop metafields, which Shopify
// removes with the app). We verify the webhook and acknowledge it.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} for ${shop} — deleting stored sessions.`);
  await db.session.deleteMany({ where: { shop } });
  return new Response();
};
