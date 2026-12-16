import type { ImageProvider } from '@/lib/marketing/images-core'

export type ImageModelOption = { id: string; label: string }

const CLOUDFLARE_MODELS: ImageModelOption[] = [
  { id: '@cf/black-forest-labs/flux-1-schnell', label: 'FLUX.1 schnell' },
  { id: '@cf/leonardo/lucid-origin', label: 'Leonardo Lucid Origin' },
  { id: '@cf/leonardo/phoenix-1.0', label: 'Leonardo Phoenix 1.0' },
  { id: '@cf/stabilityai/stable-diffusion-xl-base-1.0', label: 'Stable Diffusion XL' },
  { id: '@cf/bytedance/stable-diffusion-xl-lightning', label: 'SDXL Lightning' },
]

const OPENAI_IMAGE = /(^gpt-image|^dall-e|^chatgpt-image)/i
const GEMINI_IMAGE = /image/i

async function getJson(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000), cache: 'no-store' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json() as Promise<Record<string, unknown>>
}

/** Image models this account can really use, from the provider's own list. Never throws: `warning` says why it fell back. */
export async function listImageModels(provider: ImageProvider, key: string | null): Promise<{ models: ImageModelOption[]; source: 'api' | 'static'; warning?: string }> {
  if (provider === 'cloudflare') return { models: CLOUDFLARE_MODELS, source: 'static' }
  if (provider === 'none') return { models: [], source: 'static' }
  if (!key) return { models: [], source: 'static', warning: 'Guarda la clave para ver los modelos disponibles' }
  try {
    if (provider === 'openai') {
      const d = await getJson('https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` })
      const ids = (Array.isArray(d.data) ? d.data : []).map((m) => String((m as { id?: unknown }).id ?? '')).filter((id) => OPENAI_IMAGE.test(id)).sort().reverse()
      return { models: ids.map((id) => ({ id, label: id })), source: 'api', warning: ids.length ? undefined : 'Esta clave de OpenAI no tiene modelos de imagen habilitados' }
    }
    const d = await getJson('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { 'x-goog-api-key': key })
    const list = (Array.isArray(d.models) ? d.models : []) as Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>
    const models = list
      .filter((m) => GEMINI_IMAGE.test(m.name ?? '') && (m.supportedGenerationMethods ?? []).some((x) => x === 'generateContent' || x === 'predict'))
      .map((m) => ({ id: String(m.name).replace(/^models\//, ''), label: m.displayName || String(m.name).replace(/^models\//, '') }))
    return { models, source: 'api', warning: models.length ? undefined : 'Esta clave de Google no tiene modelos de imagen habilitados' }
  } catch (err) {
    return { models: [], source: 'static', warning: `No se pudo consultar al proveedor (${err instanceof Error ? err.message : 'error'})` }
  }
}
