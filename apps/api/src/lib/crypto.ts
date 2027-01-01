import crypto from 'node:crypto';

const DEFAULT_DEV_KEY = 'agenment-local-dev-only-change-in-prod';
const RAW_KEY = process.env.MASTER_SECRET_KEY || DEFAULT_DEV_KEY;
if (process.env.NODE_ENV === 'production' && RAW_KEY === DEFAULT_DEV_KEY) {
  console.warn('[agenment-api] WARNING: MASTER_SECRET_KEY is using the local dev default; set a random secret in production.');
}
const KEY = crypto.createHash('sha256').update(RAW_KEY).digest();

export interface EncryptedPayload {
  encryptedValue: string;
  iv: string;
  authTag: string;
}

export function encryptSecret(plaintext: string): EncryptedPayload {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedValue: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64')
  };
}

export function decryptSecret(payload: EncryptedPayload): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(payload.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(payload.encryptedValue, 'base64')),
    decipher.final()
  ]);
  return decrypted.toString('utf8');
}

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}
