import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PlatformError } from "../../platform/contracts.ts";

export interface SealedCredential { iv: string; tag: string; ciphertext: string }
export function sealCredential(key: Buffer, ref: string, secret: string): SealedCredential {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(ref));
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: encrypted.toString("base64") };
}
export function openCredential(key: Buffer, ref: string, value: SealedCredential): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64"));
    decipher.setAAD(Buffer.from(ref));
    decipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch { throw new PlatformError("provider_credential_unavailable", 503); }
}
