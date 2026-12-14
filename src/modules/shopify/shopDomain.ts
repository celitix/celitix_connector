const SHOP_PATTERN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export const isShopDomain = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 255 && SHOP_PATTERN.test(value);

/** Accepts "my-store", "my-store.myshopify.com", a store URL or an admin URL. */
export const normalizeShopDomain = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  const adminUrl =
    /^(?:https?:\/\/)?admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)/.exec(
      value,
    );
  if (adminUrl?.[1]) return `${adminUrl[1]}.myshopify.com`;

  value = value.replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  if (value && !value.includes(".")) value = `${value}.myshopify.com`;
  return isShopDomain(value) ? value : null;
};
