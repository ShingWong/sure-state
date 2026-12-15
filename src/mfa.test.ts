// SPDX-License-Identifier: MIT
import { describe, it, expect } from 'vitest'
import {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  generateTotp,
  verifyTotp,
  verifyTotpCounter,
  totpUri,
  createTotpEnrollment,
  generateRecoveryCodes,
  verifyRecoveryCode,
  consumeRecoveryCode,
} from './mfa.js'
import { createSimpleAuth } from './auth-builtin.js'

// RFC 6238 Appendix B SHA1 secret: ASCII "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'))

describe('TOTP (RFC 6238)', () => {
  it('matches RFC 6238 Appendix B SHA-1 test vectors', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ]
    for (const [seconds, expected] of vectors) {
      expect(generateTotp(RFC_SECRET, {
        time: seconds * 1000,
        digits: 8,
        algorithm: 'sha1',
      })).toBe(expected)
    }
  })

  it('round-trips base32 with case, separators, and padding tolerance', () => {
    const bytes = Buffer.from('sure-state-secret-bytes')
    const encoded = base32Encode(bytes)
    expect(base32Decode(encoded).equals(bytes)).toBe(true)
    expect(base32Decode(encoded.toLowerCase().replace(/(.{4})/g, '$1-') + '====').equals(bytes)).toBe(true)
    expect(() => base32Decode('INVALID!')).toThrow('Invalid base32')
  })

  it('generates secrets and provisioning URIs', () => {
    const secret = generateTotpSecret()
    expect(secret).toMatch(/^[A-Z2-7]+$/)
    expect(secret.length).toBeGreaterThanOrEqual(26)
    const uri = totpUri({
      secret,
      accountName: 'user@example.test',
      issuer: 'Sure Accounting',
    })
    expect(uri).toContain('otpauth://totp/Sure%20Accounting:user%40example.test?')
    expect(uri).toContain(`secret=${secret}`)
    expect(uri).toContain('digits=6')
    expect(uri).toContain('period=30')
    const enrollment = createTotpEnrollment({ accountName: 'user@example.test' })
    expect(enrollment.otpauthUri).toContain(enrollment.secret)
  })

  it('verifies within the drift window and rejects malformed or wrong codes', () => {
    const secret = generateTotpSecret()
    const time = 1_700_000_000_000
    const code = generateTotp(secret, { time })
    expect(verifyTotp(secret, code, { time })).toBe(true)
    expect(verifyTotp(secret, code, { time: time + 30_000 })).toBe(true)
    expect(verifyTotp(secret, code, { time: time + 60_000 })).toBe(false)
    expect(verifyTotp(secret, code, { time: time + 30_000, window: 0 })).toBe(false)
    expect(verifyTotp(secret, '000000', { time })).toBe(false)
    expect(verifyTotp(secret, 'abcdef', { time })).toBe(false)
    expect(verifyTotp(secret, '123', { time })).toBe(false)
    const counter = verifyTotpCounter(secret, code, { time })
    expect(counter).toBe(Math.floor(time / 1000 / 30))
  })

  it('supports SHA-256 and custom periods/digits', () => {
    const secret = generateTotpSecret()
    const time = 1_700_000_123_000
    const code = generateTotp(secret, {
      time, digits: 8, period: 60, algorithm: 'sha256',
    })
    expect(verifyTotp(secret, code, {
      time, digits: 8, period: 60, algorithm: 'sha256',
    })).toBe(true)
    expect(verifyTotp(secret, code, {
      time, digits: 8, period: 60, algorithm: 'sha1',
    })).toBe(false)
  })
})

describe('recovery codes', () => {
  it('generates salted hashes that verify and consume once', () => {
    const { codes, hashes } = generateRecoveryCodes(3)
    expect(codes).toHaveLength(3)
    expect(new Set(codes).size).toBe(3)
    for (const hash of hashes) {
      expect(hash).toContain(':')
      expect(codes.join(' ')).not.toContain(hash)
    }
    expect(verifyRecoveryCode(codes[0]!, hashes)).toBe(true)
    expect(verifyRecoveryCode(codes[0]!.toLowerCase().replace(/-/g, ''), hashes)).toBe(true)
    expect(verifyRecoveryCode('WRONG-CODE', hashes)).toBe(false)

    const first = consumeRecoveryCode(codes[0]!, hashes)
    expect(first.valid).toBe(true)
    expect(first.remainingHashes).toHaveLength(2)
    const second = consumeRecoveryCode(codes[0]!, first.remainingHashes)
    expect(second.valid).toBe(false)
    expect(second.remainingHashes).toHaveLength(2)
    expect(verifyRecoveryCode(codes[1]!, first.remainingHashes)).toBe(true)
  })
})

describe('createSimpleAuth MFA', () => {
  it('enrolls, confirms, and verifies TOTP with session state', async () => {
    let clock = 1_700_000_000_000
    const auth = createSimpleAuth({ now: () => clock, mfa: { issuer: 'Sure Test' } })
    const registered = await auth.register({ email: 'mfa@example.test', password: 'StrongPass1!' })
    expect(registered.mfaVerified).toBe(true)
    expect(await auth.authenticate(registered.token)).not.toBeNull()

    const enrollment = await auth.enrollMfa(registered.token)
    expect(enrollment.recoveryCodes).toHaveLength(10)
    expect(auth.isMfaEnabled(registered.identity.id)).toBe(false)

    const confirmCode = generateTotp(enrollment.secret, { time: clock })
    const confirmed = await auth.confirmMfa(registered.token, confirmCode)
    expect(confirmed.mfaVerified).toBe(true)
    expect(confirmed.mfaMethod).toBe('totp')
    expect(auth.isMfaEnabled(registered.identity.id)).toBe(true)

    clock += 30_000
    const login = await auth.login({
      email: 'mfa@example.test',
      password: 'StrongPass1!',
    })
    expect(login.mfaVerified).toBe(false)
    expect(await auth.getSession(login.token)).not.toBeNull()
    expect(await auth.authenticate(login.token)).toBeNull()

    // Same code as confirm is replayed: rejected.
    await expect(auth.verifyMfa(login.token, confirmCode)).rejects.toThrow('Invalid MFA code')

    const loginCode = generateTotp(enrollment.secret, { time: clock })
    const verified = await auth.verifyMfa(login.token, loginCode)
    expect(verified.mfaVerified).toBe(true)
    expect(verified.mfaVerifiedAt).toBe(clock)
    expect(verified.mfaMethod).toBe('totp')
    expect(await auth.authenticate(login.token)).not.toBeNull()
  })

  it('accepts MFA code directly at login and rejects a bad one', async () => {
    let clock = 1_700_000_000_000
    const auth = createSimpleAuth({ now: () => clock })
    const s = await auth.register({ email: 'loginmfa@example.test', password: 'StrongPass1!' })
    const enrollment = await auth.enrollMfa(s.token)
    await auth.confirmMfa(s.token, generateTotp(enrollment.secret, { time: clock }))
    clock += 30_000
    const code = generateTotp(enrollment.secret, { time: clock })

    await expect(auth.login({
      email: 'loginmfa@example.test',
      password: 'StrongPass1!',
      mfaCode: '000000',
    })).rejects.toThrow('Invalid MFA code')

    const session = await auth.login({
      email: 'loginmfa@example.test',
      password: 'StrongPass1!',
      mfaCode: code,
    })
    expect(session.mfaVerified).toBe(true)
    expect(session.mfaMethod).toBe('totp')
  })

  it('uses single-use hashed recovery codes and supports disableMfa', async () => {
    let clock = 1_700_000_000_000
    const auth = createSimpleAuth({ now: () => clock })
    const s = await auth.register({ email: 'recovery@example.test', password: 'StrongPass1!' })
    const enrollment = await auth.enrollMfa(s.token)
    await auth.confirmMfa(s.token, generateTotp(enrollment.secret, { time: clock }))
    clock += 30_000

    const login = await auth.login({
      email: 'recovery@example.test',
      password: 'StrongPass1!',
    })
    expect(login.mfaVerified).toBe(false)
    const recovery = enrollment.recoveryCodes[0]!
    const verified = await auth.verifyMfa(login.token, recovery)
    expect(verified.mfaMethod).toBe('recovery')
    expect(await auth.authenticate(login.token)).not.toBeNull()

    const login2 = await auth.login({
      email: 'recovery@example.test',
      password: 'StrongPass1!',
    })
    await expect(auth.verifyMfa(login2.token, recovery)).rejects.toThrow('Invalid MFA code')

    const nextCode = generateTotp(enrollment.secret, { time: clock })
    await auth.disableMfa(login2.token, nextCode)
    expect(auth.isMfaEnabled(s.identity.id)).toBe(false)
    const afterDisable = await auth.login({
      email: 'recovery@example.test',
      password: 'StrongPass1!',
    })
    expect(afterDisable.mfaVerified).toBe(true)
  })
})
