import bcrypt from "bcryptjs";
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "crypto";

export async function bcryptHash(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function bcryptVerify(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function qbitPbkdf2Hash(password: string): string {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 100000, 64, "sha512");
  return `@ByteArray(${salt.toString("base64")}:${key.toString("base64")})`;
}

// Bazarr+ password hash format: pbkdf2:<salt_hex>:<hash_hex>
// See /home/lavx/bazarr/bazarr/utilities/helper.py:17-20
// SHA-256, 600k iterations, 16-byte random salt, hex encoding.
export function bazarrPbkdf2Hash(password: string): string {
  const salt = randomBytes(16);
  const key = pbkdf2Sync(password, salt, 600_000, 32, "sha256");
  return `pbkdf2:${salt.toString("hex")}:${key.toString("hex")}`;
}

export function verifyBazarrPbkdf2Hash(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "pbkdf2") return false;
  const [, saltHex, hashHex] = parts;
  if (!/^[0-9a-f]+$/i.test(saltHex) || saltHex.length === 0 || saltHex.length % 2 !== 0) {
    return false;
  }
  // Bazarr+ derives a fixed 32-byte SHA-256 PBKDF2 digest (64 hex chars) and
  // rejects any digest of a different length (bazarr/utilities/helper.py:88-107).
  if (!/^[0-9a-f]{64}$/i.test(hashHex)) {
    return false;
  }
  const expected = Buffer.from(hashHex, "hex");
  const actual = pbkdf2Sync(password, Buffer.from(saltHex, "hex"), 600_000, 32, "sha256");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
