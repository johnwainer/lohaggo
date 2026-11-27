import { describe, expect, it } from 'vitest'
import { detectOpportunities, healthScore, scoreOf, type SeoFacts } from '@/lib/seo/agent/audit-core'
import { DEFAULT_SEO_CONFIG, sanitizeSeoConfig } from '@/lib/seo/agent/settings-core'

const now = new Date('2026-11-13T12:00:00Z')
const base = (): SeoFacts => ({
  now,
  services: [
    { slug: 'plomeria', name: 'Plomería', category: 'Hogar', partners: 5, popular: true, requests90d: 12, reviews: 4, goodReviews: 4 },
    { slug: 'pintura', name: 'Pintura', category: 'Hogar', partners: 0, popular: false, requests90d: 0, reviews: 0, goodReviews: 0 },
  ],
  cities: [{ slug: 'medellin', name: 'Medellín', status: 'ACTIVE' }, { slug: 'bogota', name: 'Bogotá', status: 'COMING_SOON' }],
  supply: [{ serviceSlug: 'plomeria', citySlug: 'medellin', partners: 5, requests90d: 12 }, { serviceSlug: 'plomeria', citySlug: 'bogota', partners: 2, requests90d: 3 }],
  articles: [], zeroSearches: [], gsc: null, pageTotals: [], inspections: [], botGaps: [], pages: [], speed: [], aiProbes: [], pricePageSlugs: [], thinPartnerProfiles: 0,
})
const cfg = DEFAULT_SEO_CONFIG
const keys = (f: SeoFacts, c = cfg) => detectOpportunities(f, c).map((o) => o.dedupeKey)

describe('scoreOf', () => {
  it('ranks impact, demand and focus, and stays in 0–100', () => {
    expect(scoreOf({ impact: 'high', effort: 'low' })).toBeGreaterThan(scoreOf({ impact: 'medium', effort: 'low' }))
    expect(scoreOf({ impact: 'medium', effort: 'low', demand: 50 })).toBeGreaterThan(scoreOf({ impact: 'medium', effort: 'low' }))
    expect(scoreOf({ impact: 'high', effort: 'low', demand: 1e9, focus: true })).toBeLessThanOrEqual(100)
    expect(scoreOf({ impact: 'low', effort: 'high' })).toBeGreaterThanOrEqual(0)
  })
})

describe('detectOpportunities', () => {
  it('finds supporting-article gaps for service+city keywords only for active cities with supply', () => {
    const k = keys(base())
    expect(k).toContain('kw:plomeria:medellin:precio')
    expect(k).toContain('kw:plomeria:medellin:urgente')
    expect(k.some((x) => x.includes(':bogota:'))).toBe(false)
    expect(k.some((x) => x.startsWith('kw:pintura:'))).toBe(false)
  })

  it('names the trade person people type («plomero en Medellín»)', () => {
    const o = detectOpportunities(base(), cfg).find((x) => x.dedupeKey === 'kw:plomeria:medellin:guia')!
    expect(o.keyword).toBe('plomero en Medellín')
    expect(o.targetUrl).toBe('/servicios/plomeria')
  })

  it('does not repeat an angle an article already covers', () => {
    const f = base()
    f.articles = [{ slug: 'a', title: 'Cuánto cuesta un plomero en Medellín', publishedAt: now, updatedAt: now, words: 900, seoTitle: 'x'.repeat(40), seoDescription: 'x'.repeat(100), category: null, tags: [], links: ['/servicios/plomeria'], haystack: 'Cuánto cuesta un plomero en Medellín plomeria', bodyText: 'plomería en Medellín', views: 3 }]
    const k = keys(f)
    expect(k).not.toContain('kw:plomeria:medellin:precio')
    expect(k).toContain('kw:plomeria:medellin:guia')
  })

  it('asks to put the trade person and the city in the service page title, h1 and description', () => {
    const f = base()
    f.pages = [{ url: 'u', path: '/servicios/plomeria', status: 200, title: 'Plomería a domicilio desde $70.000', description: 'Contrata plomería', h1Count: 1, h1: 'Plomería en Medellín', canonical: 'c', robots: null, jsonLd: [], imagesWithoutAlt: 0, words: 500, issues: [] }]
    expect(keys(f)).toContain('kw-onpage:plomeria:medellin')
    f.pages[0].title = 'Plomero en Medellín · Plomería desde $70.000'
    expect(keys(f)).not.toContain('kw-onpage:plomeria:medellin')
  })

  it('flags a money keyword Google does not show at all (only with Search Console connected)', () => {
    const f = base()
    expect(keys(f)).not.toContain('kw-invisible:plomeria:medellin')
    f.gsc = { days: 28, rows: [{ query: 'otra cosa', page: 'https://www.lohaggo.com/', clicks: 0, impressions: 5, ctr: 0, position: 30 }] }
    expect(keys(f)).toContain('kw-invisible:plomeria:medellin')
    f.gsc = { days: 28, rows: [{ query: 'plomero medellin', page: 'https://www.lohaggo.com/servicios/plomeria', clicks: 0, impressions: 5, ctr: 0, position: 30 }] }
    expect(keys(f)).not.toContain('kw-invisible:plomeria:medellin')
  })

  it('caps the supporting articles per service so one service does not take the backlog', () => {
    const k = detectOpportunities(base(), cfg).filter((o) => o.dedupeKey.startsWith('kw:plomeria:'))
    expect(k.length).toBeLessThanOrEqual(3)
  })

  it('turns zero-result searches over the threshold into demand gaps', () => {
    const f = base()
    f.zeroSearches = [{ term: 'impermeabilizar terraza', count: 7 }, { term: 'abc', count: 1 }]
    const k = keys(f)
    expect(k).toContain('demand:impermeabilizar-terraza')
    expect(k.filter((x) => x.startsWith('demand:'))).toHaveLength(1)
  })

  it('reads Search Console: striking distance, low CTR and cannibalization', () => {
    const f = base()
    f.gsc = {
      days: 28,
      rows: [
        { query: 'plomero medellin', page: 'https://www.lohaggo.com/servicios/plomeria', clicks: 1, impressions: 120, ctr: 0.008, position: 12 },
        { query: 'plomero medellin', page: 'https://www.lohaggo.com/blog/plomero', clicks: 0, impressions: 60, ctr: 0, position: 14 },
        { query: 'destapar cañería', page: 'https://www.lohaggo.com/servicios/plomeria', clicks: 2, impressions: 200, ctr: 0.01, position: 4 },
      ],
    }
    const k = keys(f)
    expect(k).toContain('strike:plomero-medellin')
    expect(k).toContain('cannibal:plomero-medellin')
    expect(k).toContain('ctr:/servicios/plomeria')
  })

  it('ignores queries below the impressions threshold', () => {
    const f = base()
    f.gsc = { days: 28, rows: [{ query: 'rara', page: 'https://www.lohaggo.com/x', clicks: 0, impressions: 3, ctr: 0, position: 12 }] }
    expect(keys(f).some((x) => x.startsWith('strike:'))).toBe(false)
  })

  it('flags weak article metadata, thin and stale articles and missing links', () => {
    const f = base()
    f.articles = [{ slug: 'viejo', title: 'Guía vieja', publishedAt: new Date('2025-01-01'), updatedAt: new Date('2025-01-01'), words: 200, seoTitle: null, seoDescription: 'corta', category: null, tags: [], links: [], haystack: 'Guía vieja', bodyText: 'habla de plomería sin enlazar', views: 10 }]
    const k = keys(f)
    expect(k).toEqual(expect.arrayContaining(['stale:viejo', 'thin:viejo', 'meta:viejo', 'links:viejo']))
  })

  it('turns page-audit issues into technical findings (critical = high impact)', () => {
    const f = base()
    f.pages = [{ url: 'u', path: '/servicios/plomeria', status: 200, title: 'T', description: null, h1Count: 1, h1: 'x', canonical: 'c', robots: 'noindex', jsonLd: [], imagesWithoutAlt: 0, words: 500, issues: [{ code: 'noindex_unexpected', severity: 'critical', message: 'Marcada noindex' }] }]
    const o = detectOpportunities(f, cfg).find((x) => x.dedupeKey === 'tech:/servicios/plomeria')
    expect(o?.impact).toBe('high')
  })

  it('suggests price pages for services with partners and demand but no page, and only those', () => {
    const f = base()
    expect(keys(f)).toContain('price:plomeria')
    f.pricePageSlugs = ['plomeria']
    expect(keys(f)).not.toContain('price:plomeria')
    expect(keys(f)).not.toContain('price:pintura')
  })

  it('suggests a real case when a service has enough good reviews and no case article', () => {
    expect(keys(base())).toContain('ugc:plomeria')
  })

  it('always offers the evergreen items, once, and sorts best first', () => {
    const list = detectOpportunities(base(), cfg)
    expect(list.filter((o) => o.dedupeKey === 'evergreen:gbp')).toHaveLength(1)
    for (let i = 1; i < list.length; i++) expect(list[i - 1].score).toBeGreaterThanOrEqual(list[i].score)
    expect(new Set(list.map((o) => o.dedupeKey)).size).toBe(list.length)
  })

  it('the team focus raises the score', () => {
    const plain = detectOpportunities(base(), cfg).find((o) => o.dedupeKey === 'kw:plomeria:medellin:guia')!
    const focused = detectOpportunities(base(), sanitizeSeoConfig({ focus: { services: ['plomeria'] } })).find((o) => o.dedupeKey === 'kw:plomeria:medellin:guia')!
    expect(focused.score).toBeGreaterThan(plain.score)
  })
})

describe('bot questions', () => {
  it('turns questions the bot could not answer, asked more than once, into demand gaps', () => {
    const f = base()
    f.botGaps = [{ question: '¿Hacen impermeabilización de terrazas?', count: 4 }, { question: 'hola?', count: 9 }, { question: '¿Cuánto cuesta un gasfitero?', count: 1 }]
    const k = keys(f).filter((x) => x.startsWith('botgap:'))
    expect(k).toHaveLength(1)
  })
})

describe('healthScore', () => {
  it('is 0–100 and drops with technical problems', () => {
    const f = base()
    const good = healthScore(f, []).score
    f.pages = [{ url: 'u', path: '/', status: 500, title: null, description: null, h1Count: 0, h1: null, canonical: null, robots: null, jsonLd: [], imagesWithoutAlt: 0, words: 0, issues: [{ code: 'status', severity: 'critical', message: 'x' }] }]
    const bad = healthScore(f, []).score
    expect(bad).toBeLessThan(good)
    expect(bad).toBeGreaterThanOrEqual(0)
    expect(good).toBeLessThanOrEqual(100)
  })
})

describe('articles Google has not indexed', () => {
  const art = (days: number) => ({ slug: 'cerrajeria', title: 'Cerrajería', publishedAt: new Date(now.getTime() - days * 86_400_000), updatedAt: now, words: 900, seoTitle: 'x'.repeat(40), seoDescription: 'x'.repeat(100), category: null, tags: [], links: [], haystack: 'cerrajeria', bodyText: '', views: 0 })
  it('uses the URL inspection answer', () => {
    const f = base()
    f.articles = [art(40)]
    f.inspections = [{ path: '/blog/cerrajeria', verdict: 'NEUTRAL', coverage: 'Descubierta: actualmente sin indexar', lastCrawl: null }]
    expect(keys(f)).toContain('index:cerrajeria')
    f.inspections = [{ path: '/blog/cerrajeria', verdict: 'PASS', coverage: 'Enviada e indexada', lastCrawl: '2026-11-01' }]
    expect(keys(f)).not.toContain('index:cerrajeria')
  })
  it('falls back to page totals, never to the query report', () => {
    const f = base()
    f.articles = [art(40)]
    f.pageTotals = [{ path: '/blog/otra', clicks: 1, impressions: 50 }]
    expect(keys(f)).toContain('index:cerrajeria')
    f.pageTotals = [{ path: '/blog/cerrajeria', clicks: 0, impressions: 9 }]
    expect(keys(f)).not.toContain('index:cerrajeria')
  })
  it('says nothing without Search Console data or for brand-new articles', () => {
    const f = base()
    f.articles = [art(40)]
    expect(keys(f)).not.toContain('index:cerrajeria')
    f.articles = [art(3)]
    f.inspections = [{ path: '/blog/cerrajeria', verdict: 'NEUTRAL', coverage: 'x', lastCrawl: null }]
    expect(keys(f)).not.toContain('index:cerrajeria')
  })
})

describe('services with no article come first', () => {
  const two = (): SeoFacts => {
    const f = base()
    f.services = [
      { slug: 'plomeria', name: 'Plomería', category: 'Hogar', partners: 5, popular: true, requests90d: 12, reviews: 0, goodReviews: 0 },
      { slug: 'depilacion', name: 'Depilación', category: 'Belleza', partners: 5, popular: false, requests90d: 0, reviews: 0, goodReviews: 0 },
    ]
    f.supply = [{ serviceSlug: 'plomeria', citySlug: 'medellin', partners: 5, requests90d: 12 }, { serviceSlug: 'depilacion', citySlug: 'medellin', partners: 5, requests90d: 0 }]
    f.articles = [{ slug: 'a', title: 'Plomería en Medellín', publishedAt: now, updatedAt: now, words: 900, seoTitle: null, seoDescription: null, category: null, tags: [], links: [], haystack: 'Plomería en Medellín cuánto cuesta cómo contratar', bodyText: '', views: 0 }]
    return f
  }
  it('the guide of a service named by no article outranks the extra angles of a covered one', () => {
    const list = detectOpportunities(two(), cfg)
    const lead = list.find((o) => o.dedupeKey === 'kw:depilacion:medellin:guia')
    expect(lead?.impact).toBe('high')
    expect(lead?.evidence).toMatchObject({ noArticle: true })
    const covered = list.filter((o) => o.dedupeKey.startsWith('kw:plomeria:'))
    for (const c of covered) expect(lead!.score).toBeGreaterThan(c.score)
  })
  it('does not boost a service some article already names', () => {
    const list = detectOpportunities(two(), cfg)
    expect(list.filter((o) => o.dedupeKey.startsWith('kw:plomeria:')).every((o) => !(o.evidence as { noArticle?: boolean }).noArticle)).toBe(true)
  })
})
