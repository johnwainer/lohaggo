import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { generateImages, getImageSettings, importImage, providerReady, searchPexels } from '@/lib/marketing/images'
import { liveMediaUrl } from '@/lib/marketing/media'

const logger = createLogger('marketing-web-covers')

/** Published web articles whose cover or photos live in a Cloudinary cloud that no longer exists. */
export async function articlesWithDeadCovers() {
  const rows = await prisma.marketingPostVariant.findMany({
    where: { channel: 'WEB', webPublishedAt: { not: null }, slug: { not: null } },
    select: { id: true, postId: true, slug: true, coverUrl: true, post: { select: { id: true, title: true, workspaceId: true, media: { select: { id: true, url: true }, orderBy: { position: 'asc' } } } } },
  })
  return rows.filter((r) => {
    const cover = r.coverUrl || r.post.media[0]?.url || null
    return !cover || !liveMediaUrl(cover)
  })
}

/**
 * Gives an article a new cover: an AI image when the provider is ready (landscape, no people's faces), otherwise a Pexels photo of
 * the topic; the dead files are removed. Returns where the image came from.
 */
export async function renewArticleCover(row: Awaited<ReturnType<typeof articlesWithDeadCovers>>[number]) {
  const { post } = row
  const alt = post.title.slice(0, 200)
  const dead = post.media.filter((m) => !liveMediaUrl(m.url)).map((m) => m.id)
  if (dead.length) await prisma.marketingMedia.deleteMany({ where: { id: { in: dead } } })
  let media: { id: string; url: string } | null = null
  let source = 'ai'
  const s = await getImageSettings()
  if (providerReady(s).ready) {
    try {
      const [img] = await generateImages({ workspaceId: post.workspaceId, postId: post.id, prompt: `Foto realista y luminosa, horizontal, para un artículo de blog titulado «${post.title}». Escena cotidiana de un hogar en Medellín (Colombia), sin texto ni logotipos y sin rostros reconocibles.`, orientation: 'landscape', n: 1, service: null })
      if (img) media = await importImage({ workspaceId: post.workspaceId, postId: post.id, brand: true, candidate: { source: 'ai', url: img.fullUrl, publicId: img.publicId, width: img.width, height: img.height, bytes: img.bytes, alt, credit: img.credit } })
    } catch (err) {
      logger.warn('AI cover failed, using Pexels', { postId: post.id, err: err instanceof Error ? err.message : err })
    }
  }
  if (!media) {
    source = 'pexels'
    const { results } = await searchPexels(post.title.replace(/[¿?¡!:«»"]/g, ' ').split(/\s+/).slice(0, 5).join(' '), 'landscape', 1, 10)
    const c = results[0]
    if (!c) throw new Error('Pexels no devolvió fotos')
    media = await importImage({ workspaceId: post.workspaceId, postId: post.id, brand: true, candidate: { source: 'pexels', url: c.fullUrl, width: c.width, height: c.height, alt: c.alt || alt, credit: c.credit, creditUrl: c.creditUrl } })
  }
  await prisma.marketingPostVariant.update({ where: { id: row.id }, data: { coverUrl: media.url, mediaIds: [media.id] } })
  return { source, url: media.url }
}
