import { NextRequest, NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import { auditAdminAction } from '@/lib/admin-utils'
import { marketingAuth } from '@/lib/marketing/permissions'
import { articlesWithDeadCovers, renewArticleCover } from '@/lib/marketing/web-covers'

export const maxDuration = 300

/** Superadmin: gives a new cover to the published articles whose image was lost. { dryRun?: boolean, limit?: number } — call again while `remaining` > 0. */
export async function POST(request: NextRequest) {
  const auth = await marketingAuth()
  if (!auth.ok) return auth.response
  if (!auth.access.isSuperAdmin) return NextResponse.json({ error: 'Solo el administrador de la plataforma' }, { status: 403 })
  const b = await request.json().catch(() => ({}))
  const rows = await articlesWithDeadCovers()
  if (b.dryRun === true) return NextResponse.json({ pending: rows.length, titles: rows.slice(0, 10).map((r) => r.post.title) })
  const limit = Math.min(Math.max(Number(b.limit) || 6, 1), 15)
  const started = Date.now()
  const done: Array<{ slug: string | null; source: string }> = []
  const failed: Array<{ slug: string | null; error: string }> = []
  for (const r of rows.slice(0, limit)) {
    if (Date.now() - started > 240_000) break
    try { { done.push({ slug: r.slug, source: (await renewArticleCover(r)).source }); if (r.slug) revalidatePath(`/blog/${r.slug}`) } } catch (err) { failed.push({ slug: r.slug, error: err instanceof Error ? err.message : 'error' }) }
  }
  revalidatePath('/blog')
  await auditAdminAction({ actorId: auth.admin.id, actorEmail: auth.admin.email, action: 'MARKETING_WEB_COVERS', entityType: 'MarketingPost', details: JSON.stringify({ done: done.length, failed: failed.length }), request })
  return NextResponse.json({ done, failed, remaining: rows.length - done.length })
}
