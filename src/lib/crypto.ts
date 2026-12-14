import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { env } from "./env";

// AES-256-GCM. Stored format: v1.<iv>.<tag>.<ciphertext> (base64url).
export const encrypt = (plain: string | null | undefined): string | null => {
  if (plain == null || plain === "") return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", env.ENCRYPTION_KEY, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [
    "v1",
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    data.toString("base64url"),
  ].join(".");
};

export const decrypt = (stored: string | null | undefined): string | null => {
  if (!stored) return null;
  const [version, iv, tag, data] = stored.split(".");
  if (version !== "v1" || !iv || !tag || data === undefined) {
    throw new Error("Unsupported ciphertext");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    env.ENCRYPTION_KEY,
    Buffer.from(iv, "base64url"),
    { authTagLength: 16 },
  );
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
};

/** Constant-time string comparison. */
export const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

export const hmac = (
  secret: string,
  data: string | Buffer,
  encoding: "hex" | "base64",
): string => createHmac("sha256", secret).update(data).digest(encoding);

export const sha256 = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

export const randomId = (bytes = 24): string =>
  randomBytes(bytes).toString("base64url");
