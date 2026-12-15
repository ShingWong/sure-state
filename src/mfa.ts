// SPDX-License-Identifier: MIT
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export interface TotpOptions {
  /** Number of output digits. Defaults to 6 (RFC 6238 allows 6-8). */
  digits?: number
  /** Time step in seconds. Defaults to 30. */
  period?: number
  /** HMAC digest. Defaults to `sha1` (RFC 6238 default). */
  algorithm?: 'sha1' | 'sha256' | 'sha512'
  /** Accepted adjacent time-step drift. Defaults to 1. */
  window?: number
  /** Current time in milliseconds. Defaults to `Date.now()`. */
  time?: number | Date
}

export interface TotpEnrollment {
  secret: string
  otpauthUri: string
}

export interface RecoveryCodeSet {
  codes: string[]
  hashes: string[]
}

export interface RecoveryVerification {
  valid: boolean
  remainingHashes: string[]
}

function normalizeDigits(digits: number): number {
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error('TOTP digits must be an integer between 6 and 8')
  }
  return digits
}

function normalizePeriod(period: number): number {
  if (!Number.isFinite(period) || period <= 0) {
    throw new Error('TOTP period must be a positive number of seconds')
  }
  return period
}

function normalizeWindow(window: number): number {
  if (!Number.isInteger(window) || window < 0) {
    throw new Error('TOTP window must be a non-negative integer')
  }
  return window
}

function currentMillis(time: number | Date | undefined): number {
  if (time instanceof Date) return time.getTime()
  if (typeof time === 'number') return time
  return Date.now()
}

/** RFC 4648 base32 encoding without padding. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return output
}

/** Decode base32 (case-insensitive, ignores spaces/hyphens/padding). */
export function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/g, '')
  let bits = 0
  let value = 0
  const output: number[] = []
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char)
    if (index === -1) throw new Error('Invalid base32 character')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(output)
}

/** Generate a random base32 TOTP secret (default 20 bytes / 160 bits). */
export function generateTotpSecret(bytes = 20): string {
  if (!Number.isInteger(bytes) || bytes < 16) {
    throw new Error('TOTP secret must be at least 16 bytes')
  }
  return base32Encode(randomBytes(bytes))
}

function hmacCode(
  secret: string,
  counter: number,
  digits: number,
  algorithm: 'sha1' | 'sha256' | 'sha512',
): string {
  const key = base32Decode(secret)
  if (key.length === 0) throw new Error('TOTP secret is empty')
  const counterBuffer = Buffer.alloc(8)
  counterBuffer.writeBigUInt64BE(BigInt(counter))
  const digest = createHmac(algorithm, key).update(counterBuffer).digest()
  const offset = digest[digest.length - 1]! & 0x0f
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff)
  return (binary % 10 ** digits).toString().padStart(digits, '0')
}

/**
 * Generate the RFC 6238 TOTP code for a base32 secret at the given time.
 */
export function generateTotp(secret: string, options: TotpOptions = {}): string {
  const digits = normalizeDigits(options.digits ?? 6)
  const period = normalizePeriod(options.period ?? 30)
  const algorithm = options.algorithm ?? 'sha1'
  const millis = currentMillis(options.time)
  const counter = Math.floor(millis / 1000 / period)
  return hmacCode(secret, counter, digits, algorithm)
}

/**
 * Verify a TOTP code with constant-time comparison. Returns true when the
 * code matches any step in `[counter - window, counter + window]`.
 */
export function verifyTotp(
  secret: string,
  code: string,
  options: TotpOptions = {},
): boolean {
  return verifyTotpCounter(secret, code, options) !== null
}

/**
 * Like `verifyTotp`, but returns the matched time-step counter (useful for
 * replay prevention) or `null` when no step matches.
 */
export function verifyTotpCounter(
  secret: string,
  code: string,
  options: TotpOptions = {},
): number | null {
  const digits = normalizeDigits(options.digits ?? 6)
  const period = normalizePeriod(options.period ?? 30)
  const window = normalizeWindow(options.window ?? 1)
  const algorithm = options.algorithm ?? 'sha1'
  const trimmed = String(code ?? '').trim()
  if (!/^\d+$/.test(trimmed) || trimmed.length !== digits) return null

  const millis = currentMillis(options.time)
  if (!Number.isFinite(millis) || millis < 0) return null
  const baseCounter = Math.floor(millis / 1000 / period)
  const expected = Buffer.from(trimmed, 'utf8')
  let matched: number | null = null
  for (let offset = -window; offset <= window; offset++) {
    const counter = baseCounter + offset
    if (counter < 0) continue
    const candidate = Buffer.from(
      hmacCode(secret, counter, digits, algorithm),
      'utf8',
    )
    if (
      candidate.length === expected.length &&
      timingSafeEqual(candidate, expected) &&
      matched === null
    ) {
      matched = counter
    }
  }
  return matched
}

/** Build an `otpauth://totp/...` provisioning URI for authenticator apps. */
export function totpUri(options: {
  secret: string
  accountName: string
  issuer?: string
  digits?: number
  period?: number
  algorithm?: 'sha1' | 'sha256' | 'sha512'
}): string {
  const digits = normalizeDigits(options.digits ?? 6)
  const period = normalizePeriod(options.period ?? 30)
  const algorithm = options.algorithm ?? 'sha1'
  const issuer = options.issuer ?? 'Sure'
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(options.accountName)}`
  const params = new URLSearchParams({
    secret: options.secret,
    issuer,
    algorithm: algorithm.toUpperCase(),
    digits: String(digits),
    period: String(period),
  })
  return `otpauth://totp/${label}?${params.toString()}`
}

/** Generate a fresh secret and provisioning URI in one call. */
export function createTotpEnrollment(options: {
  accountName: string
  issuer?: string
  bytes?: number
  digits?: number
  period?: number
  algorithm?: 'sha1' | 'sha256' | 'sha512'
}): TotpEnrollment {
  const secret = generateTotpSecret(options.bytes)
  return {
    secret,
    otpauthUri: totpUri({
      secret,
      accountName: options.accountName,
      ...(options.issuer !== undefined ? { issuer: options.issuer } : {}),
      ...(options.digits !== undefined ? { digits: options.digits } : {}),
      ...(options.period !== undefined ? { period: options.period } : {}),
      ...(options.algorithm !== undefined ? { algorithm: options.algorithm } : {}),
    }),
  }
}

function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function hashRecoveryCode(code: string, salt: string): string {
  const digest = createHash('sha256')
    .update(`${salt}:${normalizeRecoveryCode(code)}`)
    .digest('hex')
  return `${salt}:${digest}`
}

/** Generate single-use recovery codes and their salted hashes. */
export function generateRecoveryCodes(count = 10): RecoveryCodeSet {
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new Error('Recovery code count must be an integer between 1 and 100')
  }
  const codes: string[] = []
  const hashes: string[] = []
  const seen = new Set<string>()
  while (codes.length < count) {
    const raw = base32Encode(randomBytes(10))
    const grouped = raw.match(/.{1,4}/g)?.join('-') ?? raw
    if (seen.has(grouped)) continue
    seen.add(grouped)
    codes.push(grouped)
    hashes.push(hashRecoveryCode(grouped, randomBytes(16).toString('hex')))
  }
  return { codes, hashes }
}

function matchesRecoveryHash(code: string, stored: string): boolean {
  const separator = stored.indexOf(':')
  if (separator <= 0) return false
  const salt = stored.slice(0, separator)
  const expected = stored.slice(separator + 1)
  const actual = hashRecoveryCode(code, salt).slice(separator + 1)
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Check a recovery code without consuming it. */
export function verifyRecoveryCode(code: string, hashes: readonly string[]): boolean {
  const normalized = normalizeRecoveryCode(code)
  if (!normalized) return false
  let matched = false
  for (const hash of hashes) {
    if (matchesRecoveryHash(code, hash)) matched = true
  }
  return matched
}

/**
 * Verify and consume a recovery code. The returned `remainingHashes` never
 * contains the matched hash, so the code is single-use when callers persist
 * the remainder.
 */
export function consumeRecoveryCode(
  code: string,
  hashes: readonly string[],
): RecoveryVerification {
  const normalized = normalizeRecoveryCode(code)
  if (!normalized) return { valid: false, remainingHashes: [...hashes] }
  let matchedIndex = -1
  for (let i = 0; i < hashes.length; i++) {
    if (matchesRecoveryHash(code, hashes[i]!)) {
      matchedIndex = i
      break
    }
  }
  if (matchedIndex === -1) return { valid: false, remainingHashes: [...hashes] }
  return {
    valid: true,
    remainingHashes: hashes.filter((_, index) => index !== matchedIndex),
  }
}
