import { describe, expect, it } from "vitest";
import { decrypt, encrypt, hmac } from "../lib/crypto";
import { input, stableStringify } from "../lib/json";
import { eventByKey } from "./integrations/catalog";
import { maskPayload, normalize } from "./integrations/payload";
import { matches, parseConditions, readPath } from "./messaging/conditions";
import {
  recipientNumber,
  renderMessage,
  smsVariables,
} from "./messaging/templates";
import { verifyCallbackHmac } from "./shopify/oauth";
import { normalizeShopDomain } from "./shopify/shopDomain";

describe("crypto", () => {
  it("round-trips and never stores plaintext", () => {
    const sealed = encrypt("shpat_secret");
    expect(sealed).not.toContain("shpat_secret");
    expect(decrypt(sealed)).toBe("shpat_secret");
    expect(encrypt("")).toBeNull();
  });

  it("refuses tampered ciphertext", () => {
    const sealed = encrypt("value") ?? "";
    const [v, iv, tag, data = ""] = sealed.split(".");
    const flipped = `${data.slice(0, -2)}${data.endsWith("A") ? "B" : "A"}${data.slice(-1)}`;
    expect(() => decrypt([v, iv, tag, flipped].join("."))).toThrow();
  });
});

describe("Shopify helpers", () => {
  it("normalizes shop domains and rejects others", () => {
    expect(normalizeShopDomain("My-Store")).toBe("my-store.myshopify.com");
    expect(normalizeShopDomain("https://admin.shopify.com/store/abc")).toBe(
      "abc.myshopify.com",
    );
    expect(normalizeShopDomain("evil.com")).toBeNull();
    expect(normalizeShopDomain(42)).toBeNull();
  });

  it("verifies OAuth callback signatures", () => {
    const params = new URLSearchParams({
      shop: "a.myshopify.com",
      code: "c",
      state: "s",
      timestamp: "1",
    });
    params.set(
      "hmac",
      hmac("secret", "code=c&shop=a.myshopify.com&state=s&timestamp=1", "hex"),
    );
    expect(verifyCallbackHmac(params, "secret")).toBe(true);
    expect(verifyCallbackHmac(params, "other")).toBe(false);
    params.set("shop", "b.myshopify.com");
    expect(verifyCallbackHmac(params, "secret")).toBe(false);
  });
});

describe("conditions", () => {
  const fields = eventByKey("order_created")?.fields ?? [];

  it("accepts only the event's own fields", () => {
    expect(() =>
      parseConditions(
        [{ field: "__proto__.x", operator: "equals", value: "1" }],
        fields,
      ),
    ).toThrow();
    expect(() =>
      parseConditions(
        [{ field: "order.total", operator: "nope", value: "1" }],
        fields,
      ),
    ).toThrow();
    expect(
      parseConditions(
        [{ field: "order.total", operator: "greater_than", value: "100" }],
        fields,
      ),
    ).toEqual([
      { field: "order.total", operator: "greater_than", value: "100" },
    ]);
  });

  it("evaluates against normalized fields", () => {
    const normalized = normalize(
      "order_created",
      { id: 1, total_price: "250.00" },
      { name: "S", shopDomain: "s" },
    );
    expect(
      matches(
        [{ field: "order.total", operator: "greater_than", value: "100" }],
        normalized,
      ),
    ).toBe(true);
    expect(
      matches(
        [{ field: "order.total", operator: "less_than", value: "100" }],
        normalized,
      ),
    ).toBe(false);
    expect(readPath({}, "constructor")).toBeUndefined();
  });
});

describe("messages", () => {
  it("fills SMS variables and normalizes numbers", () => {
    const message = "Hi {#var#}, order {#var#}";
    const template = { name: "t", message, variables: smsVariables(message) };
    expect(renderMessage("sms", template, { var_1: "Demo", var_2: "#1" })).toBe(
      "Hi Demo, order #1",
    );
    expect(recipientNumber("90000 01234")).toBe("919000001234");
    expect(recipientNumber("123")).toBeNull();
  });

  it("masks contact details in payloads", () => {
    expect(
      maskPayload({
        customer: { phone: "+919000001234", email: "demo@example.com" },
      }),
    ).toEqual({
      customer: { phone: "+91******1234", email: "d***@example.com" },
    });
  });

  it("fingerprints the same rule the same, whatever the key order", () => {
    expect(stableStringify({ a: 1, b: [{ y: 2, x: 1 }] })).toBe(
      stableStringify({ b: [{ x: 1, y: 2 }], a: 1 }),
    );
  });

  it("reads ids the panel sends as numbers or strings", () => {
    expect(input(1, 12)).toBe("1");
    expect(input(" 7 ", 12)).toBe("7");
    expect(input(NaN, 12)).toBe("");
    expect(input({ id: 1 }, 12)).toBe("");
  });
});
