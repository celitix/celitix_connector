// WooCommerce events: catalog, payload normalizing and demo payload.
import { type Rec, rec, text } from "../../lib/json";
import {
  CUSTOMER,
  type EventDefinition,
  type Field,
  field,
  STORE,
} from "../integrations/catalog";
import { normalizePhone } from "../integrations/payload";

const ORDER_FIELDS = [
  ...CUSTOMER,
  field("order.id", "text"),
  field("order.number", "text"),
  field("order.total", "number"),
  field("order.currency", "text"),
  field("order.status", "text"),
  ...STORE,
];

/** `once`: a record can only trigger the event once. */
const define = (
  group: string,
  event: string,
  label: string,
  topic: string,
  fields: Field[],
  once = true,
): EventDefinition => ({
  group,
  event,
  label,
  topic,
  topics: [topic],
  fields,
  once,
});

/**
 * WooCommerce has no webhook per order status: these listen to the order webhooks and
 * match the status. A new order can already have it (e.g. paid at checkout).
 */
const byStatus = (
  event: string,
  label: string,
  status: string,
): EventDefinition => ({
  ...define("Orders", event, label, "order.updated", ORDER_FIELDS),
  topics: ["order.created", "order.updated"],
  status,
});

export const WOO_EVENTS: EventDefinition[] = [
  define(
    "Orders",
    "order_created",
    "Order Created",
    "order.created",
    ORDER_FIELDS,
  ),
  byStatus("order_processing", "Order Processing (Paid)", "processing"),
  byStatus("order_completed", "Order Completed", "completed"),
  byStatus("order_on_hold", "Order On Hold", "on-hold"),
  byStatus("order_cancelled", "Order Cancelled", "cancelled"),
  byStatus("order_refunded", "Order Refunded", "refunded"),
  byStatus("order_failed", "Order Failed", "failed"),
  define(
    "Orders",
    "order_updated",
    "Order Updated",
    "order.updated",
    ORDER_FIELDS,
    false,
  ),
  define(
    "Customers",
    "customer_created",
    "Customer Created",
    "customer.created",
    [field("customer.id", "text"), ...CUSTOMER, ...STORE],
  ),
  define(
    "Products",
    "product_updated",
    "Product Updated",
    "product.updated",
    [
      field("product.id", "text"),
      field("product.title", "text"),
      field("product.status", "text"),
      ...STORE,
    ],
    false,
  ),
];

/** One WooCommerce topic stands for several events, so logs name it by the topic. */
export const WOO_TOPIC_LABELS: Record<string, string> = {
  "order.created": "Order created",
  "order.updated": "Order updated",
  "customer.created": "Customer created",
  "product.updated": "Product updated",
};

/** Every webhook topic a WooCommerce event can listen to. */
export const WOO_TOPICS = Object.keys(WOO_TOPIC_LABELS);

const first = (...values: unknown[]): string | null => {
  for (const value of values) {
    const t = text(value);
    if (t) return t;
  }
  return null;
};

const customerOf = (record: Rec) => {
  const billing = rec(record.billing);
  const shipping = rec(record.shipping);
  const firstName = first(
    billing.first_name,
    shipping.first_name,
    record.first_name,
  );
  const lastName = first(
    billing.last_name,
    shipping.last_name,
    record.last_name,
  );
  return {
    name: text([firstName, lastName].filter(Boolean).join(" ")),
    first_name: firstName,
    phone: normalizePhone(first(billing.phone, shipping.phone)),
    email: first(billing.email, record.email),
  };
};

export const normalizeWoo = (
  eventKey: string,
  payload: Rec,
  store: { name: string | null; shopDomain: string },
): Rec => {
  const base = {
    event: eventKey,
    store: { name: store.name ?? store.shopDomain, domain: store.shopDomain },
  };
  if (eventKey === "customer_created") {
    return {
      ...base,
      customer: { id: text(payload.id), ...customerOf(payload) },
    };
  }
  if (eventKey === "product_updated") {
    return {
      ...base,
      product: {
        id: text(payload.id),
        title: text(payload.name),
        status: text(payload.status),
      },
    };
  }
  return {
    ...base,
    customer: customerOf(payload),
    order: {
      id: text(payload.id),
      number: text(payload.number),
      total: text(payload.total),
      currency: text(payload.currency),
      status: text(payload.status),
    },
  };
};

/** Order number for the log (e.g. "#1078"), otherwise the record id. */
export const wooReference = (topic: string, payload: Rec): string | null => {
  const number = topic.startsWith("order.") ? text(payload.number) : null;
  return (number ? `#${number}` : text(payload.id))?.slice(0, 100) ?? null;
};

/** Synthetic payloads for previews. No real customer data. */
export const wooDemoPayload = (eventKey: string): Rec => {
  const billing = {
    first_name: "Demo",
    last_name: "Customer",
    phone: "+919000001234",
    email: "demo.customer@example.com",
  };
  if (eventKey === "customer_created") return { id: 5001, billing };
  if (eventKey === "product_updated")
    return { id: 7001, name: "Demo Product", status: "publish" };
  return {
    id: 10245,
    number: "10245",
    total: "1499.00",
    currency: "INR",
    status:
      WOO_EVENTS.find((e) => e.event === eventKey)?.status ?? "processing",
    billing,
  };
};
