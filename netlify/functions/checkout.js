// Netlify function: opens a USD-only Stripe Checkout page for a plan.
// GET says whether checkout is ready. POST {"plan":"starter"} returns the Stripe page URL.
// The key stays in the Netlify env var STRIPE_SECRET_KEY. Never put it in this repo.
const PLANS = ["starter", "standard", "premium"];
const LIVE_SITE = "https://breezybookme.com";
const LIVE_HOSTS = ["breezybookme.com", "www.breezybookme.com"];
const PREVIEW_HOST = /^[a-z0-9-]+--remarkable-gumption-32f80a\.netlify\.app$/;

const reply = (statusCode, data) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(data),
});

exports.handler = async (event) => {
  const key = process.env.STRIPE_SECRET_KEY || "";
  const host = String((event.headers || {}).host || "").toLowerCase();
  const isPreview = PREVIEW_HOST.test(host);
  // Live keys work only on the live site, and test keys only on previews.
  const ready = isPreview ? /^(sk|rk)_test_/.test(key) : /^(sk|rk)_live_/.test(key) && LIVE_HOSTS.includes(host);

  if (event.httpMethod === "GET") return reply(200, { ready });
  if (event.httpMethod !== "POST") return reply(405, { error: "Method not allowed" });
  if (!ready) return reply(503, { error: "Checkout is not available" });

  let plan = "";
  try { plan = JSON.parse(event.body || "{}").plan; } catch (e) {}
  if (!PLANS.includes(plan)) return reply(400, { error: "Unknown plan" });

  const stripe = async (path, body) => {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}` },
      body,
    });
    const data = await res.json();
    if (!res.ok) throw new Error((data.error && data.error.message) || `Stripe error ${res.status}`);
    return data;
  };

  try {
    const monthlyKey = `breezybook_${plan}_monthly`, setupKey = `breezybook_${plan}_setup`;
    const query = new URLSearchParams([["active", "true"], ["lookup_keys[]", monthlyKey], ["lookup_keys[]", setupKey]]);
    const prices = (await stripe(`prices?${query}`)).data;
    const monthly = prices.find((p) => p.lookup_key === monthlyKey);
    const setup = prices.find((p) => p.lookup_key === setupKey);
    if (!monthly || !setup) throw new Error(`Prices for ${plan} not found. Run setup-stripe.ps1 first.`);

    const site = isPreview ? `https://${host}` : LIVE_SITE;
    const session = await stripe("checkout/sessions", new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": monthly.id,
      "line_items[0][quantity]": "1",
      "line_items[1][price]": setup.id,
      "line_items[1][quantity]": "1",
      "adaptive_pricing[enabled]": "false", // Always charge in USD, with no currency conversion.
      "managed_payments[enabled]": "false", // Not allowed for plans that include hands-on setup.
      "phone_number_collection[enabled]": "true",
      "custom_fields[0][key]": "business",
      "custom_fields[0][type]": "text",
      "custom_fields[0][label][type]": "custom",
      "custom_fields[0][label][custom]": "Business name",
      "metadata[plan]": plan,
      "subscription_data[metadata][plan]": plan,
      success_url: `${site}/welcome.html`,
      cancel_url: `${site}/#pricing`,
    }));
    return reply(200, { url: session.url });
  } catch (e) {
    console.error("Checkout failed:", e.message);
    return reply(502, { error: "Could not open checkout" });
  }
};
