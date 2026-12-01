import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH_BYTES = 12
const AUTH_TAG_LENGTH_BYTES = 16
const KEY_HEX_REGEX = /^[0-9a-fA-F]{64}$/
const FORMAT_VERSION = 'v1'

export class CryptoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CryptoError'
  }
}

function decodeHexKey(hexKey: string): Buffer {
  if (!KEY_HEX_REGEX.test(hexKey)) {
    throw new CryptoError('Invalid encryption key: expected 64 hex characters (256 bits)')
  }
  return Buffer.from(hexKey, 'hex')
}

/**
 * Encrypts a UTF-8 plaintext using AES-256-GCM with a unique random 96-bit IV.
 * Output format: v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>
 */
export function encryptSecret(plaintext: string, hexKey: string): string {
  const key = decodeHexKey(hexKey)
  const iv = randomBytes(IV_LENGTH_BYTES)
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH_BYTES,
  })

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()

  return [
    FORMAT_VERSION,
    iv.toString('base64'),
    authTag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':')
}

/**
 * Decrypts a payload produced by encryptSecret, verifying the AES-GCM auth tag.
 */
export function decryptSecret(encoded: string, hexKey: string): string {
  const key = decodeHexKey(hexKey)
  const parts = encoded.split(':')
  if (parts.length !== 4 || parts[0] !== FORMAT_VERSION) {
    throw new CryptoError('Invalid encrypted payload format')
  }

  const ivB64 = parts[1]
  const tagB64 = parts[2]
  const ctB64 = parts[3]
  if (!ivB64 || !tagB64 || !ctB64) {
    throw new CryptoError('Incomplete encrypted payload')
  }

  const iv = Buffer.from(ivB64, 'base64')
  const authTag = Buffer.from(tagB64, 'base64')
  const ciphertext = Buffer.from(ctB64, 'base64')

  if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
    throw new CryptoError('Invalid IV or authentication tag length')
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: AUTH_TAG_LENGTH_BYTES,
    })
    decipher.setAuthTag(authTag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return decrypted.toString('utf8')
  } catch (err) {
    throw new CryptoError('Failed to decrypt secret: invalid key or tampered payload', {
      cause: err,
    })
  }
}
