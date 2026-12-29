import { describe, expect, it } from 'vitest'

import { soleVerifiedPartner } from '@/lib/accounts/whatsapp-trust'

describe('soleVerifiedPartner', () => {
  const p = (id: string, verified: boolean, role = 'PARTNER', isActive = true) => ({ id, role, isActive, partnerProfile: { verified, isActive: true } })
  it('picks the verified partner among duplicates', () => {
    expect(soleVerifiedPartner([p('a', false), p('b', true)])).toBe('b')
  })
  it('with two verified accounts takes the one with more active services, then the oldest', () => {
    const q = (id: string, services: number, at: number) => ({ id, role: 'PARTNER', isActive: true, partnerProfile: { verified: true, isActive: true, createdAt: new Date(at), services: Array.from({ length: services }, () => 1) } })
    expect(soleVerifiedPartner([q('a', 2, 1), q('b', 5, 2)])).toBe('b')
    expect(soleVerifiedPartner([q('a', 3, 9), q('b', 3, 2)])).toBe('b')
  })
  it('refuses when two are verified, none is, or a client shares the number', () => {
        expect(soleVerifiedPartner([p('a', false), p('b', false)])).toBeNull()
    expect(soleVerifiedPartner([p('a', true), p('b', false, 'CLIENT')])).toBeNull()
    expect(soleVerifiedPartner([p('a', true)])).toBeNull()
  })
})
