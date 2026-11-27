// Public privacy policy page (no auth) — required for the App Store listing.
// Served at <app-url>/privacy
const UPDATED = "June 27, 2026";
const CONTACT = "privacy@example.com";

export default function Privacy() {
  return (
    <main
      style={{
        maxWidth: 760,
        margin: "0 auto",
        padding: "48px 24px 96px",
        fontFamily: "Inter, -apple-system, Segoe UI, Roboto, sans-serif",
        color: "#1f2937",
        lineHeight: 1.6,
      }}
    >
      <h1 style={{ fontSize: 32, fontWeight: 700 }}>StackGuard — Privacy Policy</h1>
      <p style={{ color: "#6b7280" }}>Last updated: {UPDATED}</p>

      <p>
        StackGuard ("we", "us") is a Shopify app that lets merchants combine
        discount rules and apply a margin guardrail at checkout. This policy
        explains what data the app accesses, how it is used, and how it is
        protected.
      </p>

      <h2 style={h2}>Data we access and store</h2>
      <ul>
        <li>
          <strong>Store credentials.</strong> When you install the app, we store
          a Shopify access token and your shop domain so the app can operate on
          your behalf. This is kept in our database for as long as the app is
          installed.
        </li>
        <li>
          <strong>Store configuration.</strong> Your discount rules and settings
          are stored in your shop's metafields (hosted by Shopify). The app reads
          your products, collections, and discounts to provide its functionality.
        </li>
        <li>
          <strong>No customer personal data.</strong> StackGuard does not collect,
          store, or process the personal data of your customers (names, emails,
          addresses, or payment details).
        </li>
      </ul>

      <h2 style={h2}>How we use data</h2>
      <p>
        Data is used solely to provide the app's functionality — computing and
        applying discount rules and the margin guardrail at checkout. We do not
        sell, rent, or share your data with third parties for marketing.
      </p>

      <h2 style={h2}>Subprocessors</h2>
      <ul>
        <li><strong>Render</strong> — application hosting (United States).</li>
        <li><strong>Neon</strong> — database hosting for session storage (United States).</li>
        <li><strong>Shopify</strong> — platform and data storage for your store configuration.</li>
      </ul>

      <h2 style={h2}>Data retention and deletion</h2>
      <p>
        When you uninstall the app, we delete your stored session credentials. We
        also honor Shopify's mandatory privacy webhooks: <code>shop/redact</code>{" "}
        (removes your store's data after uninstall), <code>customers/redact</code>,
        and <code>customers/data_request</code>. Because we do not store customer
        personal data, customer redaction and data-request webhooks return no
        personal data.
      </p>

      <h2 style={h2}>Security</h2>
      <p>
        All data is transmitted over encrypted connections (HTTPS/TLS). Access
        tokens are stored in our database and used only to make authorized Shopify
        API requests on your behalf.
      </p>

      <h2 style={h2}>Changes to this policy</h2>
      <p>
        We may update this policy from time to time. Material changes will be
        reflected by updating the "Last updated" date above.
      </p>

      <h2 style={h2}>Contact</h2>
      <p>
        Questions about this policy or your data? Contact us at{" "}
        <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
      </p>
    </main>
  );
}

const h2: React.CSSProperties = { fontSize: 20, fontWeight: 600, marginTop: 32 };
