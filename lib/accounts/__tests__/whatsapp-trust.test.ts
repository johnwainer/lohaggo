import { describe, expect, it } from 'vitest'

import { soleVerifiedPartner } from '@/lib/accounts/whatsapp-trust'

describe('soleVerifiedPartner', () => {
  const p = (id: string, verified: boolean, role = 'PARTNER', isActive = true) => ({ id, role, isActive, partnerProfile: { verified, isActive: true } })
  it('picks the only verified partner among duplicates', () => {
    expect(soleVerifiedPartner([p('a', false), p('b', true)])).toBe('b')
  })
  it('refuses when two are verified, none is, or a client shares the number', () => {
    expect(soleVerifiedPartner([p('a', true), p('b', true)])).toBeNull()
    expect(soleVerifiedPartner([p('a', false), p('b', false)])).toBeNull()
    expect(soleVerifiedPartner([p('a', true), p('b', false, 'CLIENT')])).toBeNull()
    expect(soleVerifiedPartner([p('a', true)])).toBeNull()
  })
})
