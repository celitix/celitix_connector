// Platforms and the normalized events a message can be sent for.

export interface Field {
  path: string;
  type: "text" | "number" | "phone" | "email" | "date";
  label: string;
}

export interface EventDefinition {
  group: string;
  event: string;
  label: string;
  /** The main webhook topic, shown in the panel. */
  topic: string;
  /** Every webhook topic the event listens to. */
  topics: string[];
  /** Only deliveries whose record has this status stand for the event. */
  status?: string;
  fields: Field[];
  /** A state change: one record can trigger it only once. */
  once: boolean;
}

/** Shopify, WooCommerce, LeadSquared, Zoho CRM, Zoho Desk, Freshdesk, Freshsales, Slack, Salesforce and Google Sheets/Forms are ported so far; the rest stay listed as not yet available. */
export const PLATFORMS = [
  [
    "shopify",
    "Shopify",
    "E-commerce",
    "Send WhatsApp and SMS messages for your store orders and customers.",
    true,
  ],
  [
    "woocommerce",
    "WooCommerce",
    "E-commerce",
    "Send WhatsApp and SMS messages for your WordPress store orders and customers.",
    true,
  ],
  [
    "leadsquared",
    "LeadSquared",
    "CRM",
    "Send WhatsApp and SMS messages when a lead is created or changes stage.",
    true,
  ],
  [
    "zoho",
    "Zoho CRM",
    "CRM",
    "Send WhatsApp and SMS messages when your CRM records are added or updated.",
    true,
  ],
  [
    "salesforce",
    "Salesforce",
    "CRM",
    "Send WhatsApp and SMS messages when your Salesforce records are added or updated.",
    true,
  ],
  [
    "zohodesk",
    "Zoho Desk",
    "Helpdesk",
    "Send WhatsApp and SMS updates when a support ticket is created or closed.",
    true,
  ],
  [
    "freshworks",
    "Freshworks",
    "Helpdesk & CRM",
    "Send WhatsApp and SMS messages for Freshdesk tickets and Freshsales contacts.",
    true,
  ],
  [
    "googlesheets",
    "Google Sheets",
    "Spreadsheet",
    "Send WhatsApp and SMS messages when a new lead row is ready in your sheet.",
    true,
  ],
  [
    "googleforms",
    "Google Forms",
    "Forms",
    "Send WhatsApp and SMS messages when someone submits your form.",
    true,
  ],
  [
    "slack",
    "Slack",
    "Team chat",
    "Message people who post or join in Slack, and post event alerts to your Slack channels.",
    true,
  ],
].map(([platform, name, category, description, available]) => ({
  platform: platform as string,
  name: name as string,
  category: category as string,
  description: description as string,
  available: available as boolean,
}));

/** A catalog entry that stands for several connection platforms. */
const PLATFORM_FAMILIES: Record<string, string[]> = {
  freshworks: ["freshdesk", "freshsales"],
};

/** The connection platforms a catalog entry stands for. */
export const familyOf = (platform: string): string[] =>
  Object.hasOwn(PLATFORM_FAMILIES, platform)
    ? (PLATFORM_FAMILIES[platform] as string[])
    : [platform];

export const inPlatform = (platform: string, connectionPlatform: string) =>
  familyOf(platform).includes(connectionPlatform);

export const field = (path: string, type: Field["type"]): Field => ({
  path,
  type,
  label: path,
});

export const STORE = [
  field("store.name", "text"),
  field("store.domain", "text"),
];
export const CUSTOMER = [
  field("customer.name", "text"),
  field("customer.first_name", "text"),
  field("customer.phone", "phone"),
  field("customer.email", "email"),
];
const ORDER = [
  field("order.id", "text"),
  field("order.number", "text"),
  field("order.total", "number"),
  field("order.currency", "text"),
  field("order.financial_status", "text"),
];
const ORDER_FIELDS = [...CUSTOMER, ...ORDER, ...STORE];
const SHIPMENT_FIELDS = [
  ...CUSTOMER,
  field("order.id", "text"),
  field("order.number", "text"),
  field("shipment.status", "text"),
  field("shipment.tracking_company", "text"),
  field("shipment.tracking_number", "text"),
  field("shipment.tracking_url", "text"),
  ...STORE,
];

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

/** Shopify's events. Every event is offered; Shopify refuses the ones the app has no permission for. */
export const EVENTS: EventDefinition[] = [
  define(
    "Orders",
    "order_created",
    "Order Created",
    "orders/create",
    ORDER_FIELDS,
  ),
  define("Orders", "order_paid", "Order Paid", "orders/paid", ORDER_FIELDS),
  define(
    "Orders",
    "order_fulfilled",
    "Order Fulfilled",
    "orders/fulfilled",
    ORDER_FIELDS,
  ),
  define(
    "Orders",
    "order_partially_fulfilled",
    "Order Partially Fulfilled",
    "orders/partially_fulfilled",
    ORDER_FIELDS,
  ),
  define(
    "Orders",
    "order_cancelled",
    "Order Cancelled",
    "orders/cancelled",
    ORDER_FIELDS,
  ),
  define(
    "Orders",
    "order_updated",
    "Order Updated",
    "orders/updated",
    ORDER_FIELDS,
    false,
  ),
  define("Orders", "refund_created", "Refund Created", "refunds/create", [
    field("refund.id", "text"),
    field("refund.amount", "number"),
    field("refund.currency", "text"),
    field("order.id", "text"),
    ...STORE,
  ]),
  define(
    "Orders",
    "draft_order_created",
    "Draft Order Created",
    "draft_orders/create",
    ORDER_FIELDS,
  ),
  define(
    "Shipping",
    "shipment_created",
    "Shipment Created",
    "fulfillments/create",
    SHIPMENT_FIELDS,
  ),
  define(
    "Shipping",
    "shipment_updated",
    "Shipment Updated",
    "fulfillments/update",
    SHIPMENT_FIELDS,
    false,
  ),
  define(
    "Customers",
    "customer_created",
    "Customer Created",
    "customers/create",
    [field("customer.id", "text"), ...CUSTOMER, ...STORE],
  ),
  define(
    "Products",
    "product_updated",
    "Product Updated",
    "products/update",
    [
      field("product.id", "text"),
      field("product.title", "text"),
      field("product.status", "text"),
      ...STORE,
    ],
    false,
  ),
];

/** A Shopify event by its key. For any platform, use eventOf in ./platforms. */
export const eventByKey = (key: unknown): EventDefinition | null =>
  EVENTS.find((e) => e.event === key) ?? null;

export const enabledEvents = (store: { enabledEvents: unknown }): string[] =>
  Array.isArray(store.enabledEvents)
    ? store.enabledEvents.filter((e): e is string => typeof e === "string")
    : [];
