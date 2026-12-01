import { describe, it, expect } from 'vitest'
import { encryptSecret, decryptSecret, CryptoError } from '../crypto.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)

describe('AES-256-GCM encryption (T7)', () => {
  it('encrypts plaintext so it is not readable in clear and decrypts back identically', () => {
    const plaintext = JSON.stringify({ sessionId: 'sess-123', token: 'secret-token-xyz' })
    const encrypted = encryptSecret(plaintext, KEY_A)

    expect(encrypted).not.toContain('sess-123')
    expect(encrypted).not.toContain('secret-token-xyz')

    const decrypted = decryptSecret(encrypted, KEY_A)
    expect(decrypted).toBe(plaintext)
  })

  it('uses a unique random IV for every encryption of the same plaintext', () => {
    const plaintext = 'identical-secret-payload'
    const enc1 = encryptSecret(plaintext, KEY_A)
    const enc2 = encryptSecret(plaintext, KEY_A)

    expect(enc1).not.toBe(enc2)
    expect(decryptSecret(enc1, KEY_A)).toBe(plaintext)
    expect(decryptSecret(enc2, KEY_A)).toBe(plaintext)
  })

  it('fails explicitly when decrypting with a different key', () => {
    const encrypted = encryptSecret('top-secret', KEY_A)
    expect(() => decryptSecret(encrypted, KEY_B)).toThrow(CryptoError)
  })

  it('fails explicitly when ciphertext or auth tag is tampered with', () => {
    const encrypted = encryptSecret('integrity-check', KEY_A)
    const parts = encrypted.split(':')
    expect(parts.length).toBe(4)

    // Tamper with ciphertext
    const tamperedPayload = `${parts[0]}:${parts[1]}:${parts[2]}:AAAA${parts[3]?.slice(4) ?? ''}`
    expect(() => decryptSecret(tamperedPayload, KEY_A)).toThrow(CryptoError)

    // Tamper with auth tag
    const tamperedTag = `${parts[0]}:${parts[1]}:AAAA${parts[2]?.slice(4) ?? ''}:${parts[3]}`
    expect(() => decryptSecret(tamperedTag, KEY_A)).toThrow(CryptoError)
  })

  it('rejects invalid encryption key formats', () => {
    expect(() => encryptSecret('data', 'too-short')).toThrow(CryptoError)
    expect(() => decryptSecret('v1:aa:bb:cc', 'not-hex'.repeat(10))).toThrow(CryptoError)
  })
})
