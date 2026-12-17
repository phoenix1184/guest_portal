import crypto from "node:crypto";
import {
  createVerificationToken,
  sha256
} from "./prod-src-lib-token-crypto.js";
import { config } from "../prod-src-config.js";

const algorithm = "aes-256-gcm";
const key = Buffer.from(config.security.hotspotCredentialEncryptionKey, "hex");

type EncryptedCredential = {
  ciphertext: string;
  iv: string;
  tag: string;
};

export function encryptCredential(value: string): EncryptedCredential {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(algorithm, key, iv);

  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final()
  ]);

  const tag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64")
  };
}

export function decryptCredential(encrypted: EncryptedCredential): string {
  const decipher = crypto.createDecipheriv(
    algorithm,
    key,
    Buffer.from(encrypted.iv, "base64")
  );

  decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));

  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final()
  ]);

  return plaintext.toString("utf8");
}

export { createVerificationToken, sha256 };
