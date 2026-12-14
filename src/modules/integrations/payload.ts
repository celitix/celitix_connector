// Turns Shopify payloads into normalized fields, and masks personal data.
import { type Rec, rec, text } from "../../lib/json";

const first = (...values: unknown[]): string | null => {
  for (const value of values) {
    const t = text(value);
    if (t) return t;
  }
  return null;
};
const joinName = (record: unknown): string | null => {
  const r = rec(record);
  return text(
    [text(r.first_name), text(r.last_name)].filter(Boolean).join(" "),
  );
};

export const normalizePhone = (value: unknown): string | null => {
  const raw = text(value);
  if (!raw) return null;
  const phone = raw.replace(/[\s().-]/g, "");
  return /^\+?\d{7,15}$/.test(phone) ? phone : null;
};

const normalizeCustomer = (customer: unknown, orderValue: unknown = {}) => {
  const c = rec(customer);
  const order = rec(orderValue);
  const shipping = rec(order.shipping_address);
  const billing = rec(order.billing_address);
  return {
    id: text(c.id),
    name: first(joinName(c), joinName(shipping), joinName(billing)),
    first_name: first(c.first_name, shipping.first_name, billing.first_name),
    phone: normalizePhone(
      first(
        c.phone,
        order.phone,
        shipping.phone,
        billing.phone,
        rec(c.default_address).phone,
      ),
    ),
    email: first(c.email, order.email),
  };
};

export const normalize = (
  eventKey: string,
  payload: Rec,
  store: { name: string | null; shopDomain: string },
): Rec => {
  const base = {
    event: eventKey,
    store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
  };
  if (eventKey === "customer_created") {
    return { ...base, customer: normalizeCustomer(payload) };
  }
  if (eventKey === "product_updated") {
    return {
      ...base,
      product: {
        id: text(payload.id),
        title: text(payload.title),
        status: text(payload.status),
      },
    };
  }
  if (eventKey === "refund_created") {
    const transactions = Array.isArray(payload.transactions)
      ? payload.transactions
      : [];
    const amount = transactions.reduce(
      (sum: number, t) => sum + (Number(rec(t).amount) || 0),
      0,
    );
    return {
      ...base,
      refund: {
        id: text(payload.id),
        amount: transactions.length ? amount.toFixed(2) : null,
        currency: text(rec(transactions[0]).currency),
      },
      order: { id: text(payload.order_id) },
    };
  }
  if (eventKey.startsWith("shipment_")) {
    return {
      ...base,
      customer: normalizeCustomer(null, {
        email: payload.email,
        shipping_address: payload.destination,
      }),
      order: {
        id: text(payload.order_id),
        number: text((text(payload.name) ?? "").split(".")[0]),
      },
      shipment: {
        status: first(payload.shipment_status, payload.status),
        tracking_company: text(payload.tracking_company),
        tracking_number: text(payload.tracking_number),
        tracking_url: text(payload.tracking_url),
      },
    };
  }
  return {
    ...base,
    customer: normalizeCustomer(payload.customer, payload),
    order: {
      id: text(payload.id),
      number: text(payload.name),
      total: text(payload.total_price),
      currency: text(payload.currency),
      financial_status: text(payload.financial_status),
    },
  };
};

/**
 * Human-readable reference shown in the activity log. Shipments use the order id, which
 * customer redaction also matches on.
 */
export const referenceOf = (topic: string, payload: Rec): string | null =>
  text(
    /^(draft_)?orders\//.test(topic)
      ? payload.name
      : (payload.order_id ?? payload.id),
  )?.slice(0, 100) ?? null;

export const maskPhone = (value: string): string =>
  value.length <= 6 ? "******" : `${value.slice(0, 3)}******${value.slice(-4)}`;

const maskEmail = (value: string): string => {
  const [user = "", domain] = value.split("@");
  return domain ? `${user.slice(0, 1)}***@${domain}` : "***";
};

const HIDDEN =
  /^(address1|address2|zip|latitude|longitude|browser_ip|client_details|token|cart_token|checkout_token|order_status_url|payment_details|landing_site|referring_site|note_attributes)$/i;

/** Deep copy with contact details and addresses hidden. */
export const maskPayload = (value: unknown, key = ""): unknown => {
  if (value == null) return value;
  if (HIDDEN.test(key)) return "***";
  if (Array.isArray(value)) return value.map((item) => maskPayload(item, key));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, maskPayload(v, k)]),
    );
  }
  const scalar = text(value);
  if (scalar && /phone|mobile/i.test(key)) return maskPhone(scalar);
  if (typeof value === "string" && /email/i.test(key)) return maskEmail(value);
  return value;
};

/** Synthetic payloads for previews. No real customer data. */
const demoCustomer = {
  id: 5001,
  first_name: "Demo",
  last_name: "Customer",
  phone: "+919000001234",
  email: "demo.customer@example.com",
};

export const demoPayload = (eventKey: string): Rec => {
  if (eventKey === "customer_created") return { ...demoCustomer };
  if (eventKey === "product_updated")
    return { id: 7001, title: "Demo Product", status: "active" };
  if (eventKey === "refund_created") {
    return {
      id: 9001,
      order_id: 10245,
      transactions: [{ amount: "499.00", currency: "INR" }],
    };
  }
  if (eventKey.startsWith("shipment_")) {
    return {
      id: 8001,
      order_id: 10245,
      name: "#10245.1",
      status: "success",
      tracking_company: "Demo Courier",
      tracking_number: "TRACK123",
      tracking_url: "https://example.com/track/TRACK123",
      destination: demoCustomer,
    };
  }
  return {
    id: 10245,
    name: "#10245",
    total_price: "1499.00",
    currency: "INR",
    financial_status: "paid",
    customer: { ...demoCustomer },
  };
};
