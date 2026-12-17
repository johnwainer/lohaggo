/**
 * Supabase's pooler in transaction mode (port 6543) does not support Prisma's prepared statements: without
 * `pgbouncer=true` every connection is re-prepared and the server fills with DEALLOCATE/ROLLBACK noise.
 * Adds the flag when the URL points to that port and does not say it. Anything else is left as it is.
 */
export function withPoolerParams(url: string | undefined): string | undefined {
  if (!url) return url
  try {
    const u = new URL(url)
    if (u.port === '6543' && !u.searchParams.has('pgbouncer')) {
      u.searchParams.set('pgbouncer', 'true')
      return u.toString()
    }
  } catch {
    /* not a URL: leave it */
  }
  return url
}
