import { describe, expect, it } from 'vitest'
import { withPoolerParams } from '@/lib/prisma-url'

describe('withPoolerParams', () => {
  it('agrega pgbouncer=true al pooler en modo transacción (6543)', () => {
    expect(withPoolerParams('postgresql://u:p@aws-0-us-east-1.pooler.supabase.com:6543/postgres')).toContain('pgbouncer=true')
  })
  it('respeta lo que la URL ya dice', () => {
    const url = 'postgresql://u:p@host:6543/postgres?pgbouncer=false'
    expect(withPoolerParams(url)).toBe(url)
  })
  it('no toca la conexión directa ni valores vacíos', () => {
    expect(withPoolerParams('postgresql://u:p@db.x.supabase.co:5432/postgres')).toBe('postgresql://u:p@db.x.supabase.co:5432/postgres')
    expect(withPoolerParams(undefined)).toBeUndefined()
  })
})
