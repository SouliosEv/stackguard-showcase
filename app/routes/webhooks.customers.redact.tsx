import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

// GDPR: a store asked us to erase a specific customer's data.
// StackGuard stores no customer personal data, so there is nothing to delete.
// We verify the webhook and acknowledge it.
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} for ${shop} — no customer data to redact.`);
  return new Response();
};
