import type { Metadata } from 'next'
import { prisma } from '@/lib/prisma'
import { notFound } from 'next/navigation'
import { cache } from 'react'
import { getPublicTrustSafe, publicWhatsappPhone } from '@/lib/public/trust'
import { jsonLdScript } from '@/lib/marketing/seo'
import ReactDOM from 'react-dom'
import { loadPublicService } from '@/lib/services/public-service'
import { tradeTitle } from '@/lib/seo/agent/keywords-core'
import { RelatedGuides, RELATED_TOPICS } from '@/components/public/RelatedGuides'
import { faqJsonLd, focusZones, isFocusService, serviceFaq, serviceZonePath } from '@/lib/public/serviceZones'
import { FaqList, HowItWorks, ZoneLinks } from '@/components/public/ServiceSeoBlocks'
import { STAT_MINIMUMS } from '@/lib/public/claims'
import { citiesLine, clientPayment, guarantee, verificationLong, verificationShort } from '@/lib/public/copy'
import { ServiceLinksSection } from '@/components/public/ServiceLinksSection'
import { defaultOgImages, pesosCO } from '@/lib/seo/site'
import { priceFrom } from '@/lib/public/price-from'

type Props = { params: Promise<{ slug: string }>; children: React.ReactNode }
export const revalidate = 3600

/**
 * Without generateStaticParams a dynamic route is rendered on every request (no-store, a new database trip each time: ~0.4 s
 * of server time and no CDN). An empty list makes it ISR: no work at build, the first visit renders and every other one
 * is served from the cache until the revalidate time. The page is public and the same for everyone.
 */
export async function generateStaticParams() {
  return []
}


const BASE_URL = 'https://www.lohaggo.com'

function buildKeywords(name: string, category: string): string[] {
  const base = [
    `${name.toLowerCase()} en Medellín`,
    `${name.toLowerCase()} Colombia`,
    `contratar ${name.toLowerCase()}`,
    `${name.toLowerCase()} a domicilio`,
    `${name.toLowerCase()} verificado`,
    `servicio de ${name.toLowerCase()}`,
    `${category.toLowerCase()} Medellín`,
    'servicios profesionales Colombia',
    'LoHaggo',
  ]
  return base
}

/** Verified, active partners offering the service, and the rating from their real reviews of it. */
const serviceTrust = cache(async (serviceId: string) => {
  const partnerWhere = { verified: true, isActive: true }
  const [verifiedPartners, medellinPartners, rating, cheapest] = await Promise.all([
    prisma.partnerService.count({ where: { serviceId, active: true, partner: partnerWhere } }),
    prisma.partnerService.count({ where: { serviceId, active: true, partner: { ...partnerWhere, city: 'MEDELLIN' } } }),
    prisma.review.aggregate({
      where: { clientToPartnerRating: { not: null }, booking: { serviceId, partner: partnerWhere } },
      _avg: { clientToPartnerRating: true },
      _count: { clientToPartnerRating: true },
    }),
    // The same «desde» the page shows (lib/public/price-from.ts): the cheapest price an available partner offers in Medellín
    prisma.partnerService.aggregate({ where: { serviceId, active: true, city: 'MEDELLIN', partner: { ...partnerWhere, isAvailable: true } }, _min: { price: true } }),
  ])
  const reviews = rating._count.clientToPartnerRating
  const avg = rating._avg.clientToPartnerRating
  return {
    verifiedPartners,
    medellinPartners,
    minPartnerPrice: cheapest._min.price ?? null,
    rating: avg && reviews >= STAT_MINIMUMS.reviewsForRating ? { value: (Math.round(avg * 10) / 10).toFixed(1), reviews } : null,
  }
})

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params

  const service = await prisma.service.findUnique({
    where: { slug },
    select: {
      name: true,
      description: true,
      id: true,
      icon: true,
      basePrice: true,
      category: { select: { name: true } },
    },
  })

  if (!service) return notFound()

  const [{ verifiedPartners, minPartnerPrice }, trust] = await Promise.all([
    serviceTrust(service.id).catch(() => ({ verifiedPartners: 0, minPartnerPrice: null as number | null })),
    getPublicTrustSafe(),
  ])

  // The root layout's title template adds « | LoHaggo»
  const lower = service.name.toLowerCase()
  const fromAmount = priceFrom(service, minPartnerPrice ? [minPartnerPrice] : []).amount
  // The visible title is this plus « | LoHaggo»: Google cuts it at ~60 characters
  const fitTitle = (...options: string[]) => options.find((o) => o.length <= 50) ?? options[options.length - 1]
  // People type «plomero en Medellín», not «plomería»: the trade person leads the title when there is one
  const trade = tradeTitle(slug)
  const title = verifiedPartners > 0
    ? trade
      ? fitTitle(`${trade} en Medellín · ${service.name} desde ${pesosCO(fromAmount)}`, `${trade} en Medellín · desde ${pesosCO(fromAmount)}`, `${trade} en Medellín`)
      : fitTitle(`${service.name} a domicilio en Medellín · desde ${pesosCO(fromAmount)}`, `${service.name} en Medellín · desde ${pesosCO(fromAmount)}`, `${service.name} en Medellín`)
    : `${service.name} en Medellín: próximamente`
  const showCount = trust.claims.trust_real_stats && verifiedPartners >= STAT_MINIMUMS.verifiedPartners
  const intro = service.description.trim().replace(/[.\s]+$/, '')
  const lead = trade ? `Contrata un ${trade.toLowerCase()} en Medellín: ${lower} a domicilio con profesionales verificados.` : `Contrata ${lower} a domicilio en Medellín con profesionales verificados.`
  const priceLine = `Desde ${pesosCO(fromAmount)} COP.`
  const payLine = `${clientPayment(trust)} Pide en línea.`
  const countLine = showCount ? `${verifiedPartners} socios verificados disponibles.` : ''
  const fitDescription = (parts: string[]) => {
    const text = parts.filter(Boolean).join(' ')
    return text.length <= 160 ? text : null
  }
  const shortIntro = (max: number) => {
    if (!intro) return ''
    if (intro.length + 1 <= max) return `${intro}.`
    const cut = intro.slice(0, max - 2).replace(/\s+\S*$/, '').replace(/[,;:\s]+$/, '')
    return cut.length >= 25 ? `${cut}…` : ''
  }
  const description =
    fitDescription([lead, intro ? `${intro}.` : '', countLine, priceLine, payLine]) ??
    fitDescription([lead, intro ? `${intro}.` : '', priceLine, payLine]) ??
    fitDescription([lead, shortIntro(160 - lead.length - priceLine.length - payLine.length - 3), priceLine, payLine]) ??
    fitDescription([lead, priceLine, payLine]) ??
    `${lead} ${priceLine}`.slice(0, 160)
  const url = `${BASE_URL}/servicios/${slug}`

  return {
    title,
    description,
    keywords: buildKeywords(service.name, service.category.name),
    alternates: { canonical: url },
    robots: verifiedPartners > 0 ? undefined : { index: false, follow: true },
    openGraph: {
      title,
      description,
      url,
      siteName: 'LoHaggo',
      locale: 'es_CO',
      type: 'website',
      images: defaultOgImages(`${service.name} a domicilio en Medellín – LoHaggo`),
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: defaultOgImages().map((i) => i.url),
      creator: '@lohaggo',
    },
  }
}

export default async function ServiceSlugLayout({ params, children }: Props) {
  const { slug } = await params
  const trade = tradeTitle(slug)
  // The client page asks this endpoint after hydration (the content of the page waits for it): start the request with the HTML
  ReactDOM.preload(`/api/services/${slug}?city=medellin`, { as: 'fetch', crossOrigin: 'anonymous' })
  // The same data goes inside the HTML: the page paints its content at hydration without waiting for a request
  const embedded = await loadPublicService(slug, 'medellin').catch(() => null)

  const service = await prisma.service.findUnique({
    where: { slug },
    select: {
      id: true,
      name: true,
      description: true,
      basePrice: true,
      category: { select: { name: true } },
    },
  })

  if (!service) return <>{children}</>

  const [{ verifiedPartners, medellinPartners, rating, minPartnerPrice }, trust, whatsappPhone] = await Promise.all([
    serviceTrust(service.id).catch(() => ({ verifiedPartners: 0, medellinPartners: 0, rating: null, minPartnerPrice: null as number | null })),
    getPublicTrustSafe(),
    publicWhatsappPhone().catch(() => null),
  ])
  // Real ratings only, and only when the public stats switch is on
  const shownRating = trust.claims.trust_real_stats ? rating : null
  const coverage = citiesLine(trust)

  const url = `${BASE_URL}/servicios/${slug}`

  // A Service offered by LoHaggo (an Organization), not a LocalBusiness: the business schema lives in the root layout
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Service',
    name: `${service.name} a domicilio en Medellín`,
    serviceType: service.name,
    category: service.category.name,
    description: service.description,
    url,
    provider: {
      '@type': 'Organization',
      name: 'LoHaggo',
      url: BASE_URL,
      logo: `${BASE_URL}/icon-512.png`,
    },
    areaServed: {
      '@type': 'City',
      name: 'Medellín',
      containedIn: { '@type': 'Country', name: 'Colombia' },
    },
    offers: {
      '@type': 'Offer',
      priceCurrency: 'COP',
      priceSpecification: { '@type': 'PriceSpecification', minPrice: service.basePrice, priceCurrency: 'COP' },
      availability: 'https://schema.org/InStock',
      url,
    },
    aggregateRating: shownRating ? {
      '@type': 'AggregateRating',
      ratingValue: shownRating.value,
      reviewCount: shownRating.reviews.toString(),
      bestRating: '5',
      worstRating: '1',
    } : undefined,
    breadcrumb: {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Inicio', item: BASE_URL },
        { '@type': 'ListItem', position: 2, name: 'Servicios', item: `${BASE_URL}/servicios` },
        { '@type': 'ListItem', position: 3, name: service.name, item: url },
      ],
    },
  }

  const fromAmount = priceFrom(service, minPartnerPrice ? [minPartnerPrice] : []).amount
  const priceFormatted = Math.round(fromAmount).toLocaleString('es-CO')

  // Crawlable guide (how it works, zones, FAQ): only for services with verified partners, as the sitemap
  const zoneLinks = isFocusService(slug)
    ? focusZones().map((z) => ({ href: serviceZonePath(slug, z.key), label: `${service.name} en ${z.name}` }))
    : []
  const faq = verifiedPartners > 0
    ? serviceFaq({
        serviceName: service.name,
        basePrice: service.basePrice,
        medellinPartners,
        trust,
        hasWhatsapp: Boolean(whatsappPhone),
        zoneNames: isFocusService(slug) ? focusZones().map((z) => z.name) : undefined,
      })
    : []

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {/*
        Server-rendered SEO header — visible to Google crawlers and users during hydration.
        Provides real text content so the page is never seen as a Soft 404.
        This section renders server-side before any client JS runs.
      */}
      <section
        style={{
          background: 'linear-gradient(135deg, #0066CC 0%, #0052a3 100%)',
          color: 'white',
          padding: '2rem 1.5rem 1.5rem',
        }}
        aria-label={`Información sobre ${service.name}`}
      >
        <div style={{ maxWidth: '900px', margin: '0 auto' }}>
          <p style={{ fontSize: '0.8rem', opacity: 0.8, marginBottom: '0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            {service.category.name} · Medellín, Colombia
          </p>
          <h1 style={{ fontSize: 'clamp(1.4rem, 4vw, 2rem)', fontWeight: 800, marginBottom: '0.75rem', lineHeight: 1.2 }}>
            {trade ? `${trade} en Medellín · ${service.name}` : `${service.name} en Medellín`}
          </h1>
          <p style={{ fontSize: '0.95rem', opacity: 0.9, marginBottom: '1.25rem', maxWidth: '600px', lineHeight: 1.5 }}>
            {service.description}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '1rem', fontSize: '0.85rem' }}>
            {shownRating && (
              <span style={{ background: 'rgba(255,255,255,0.15)', padding: '0.35rem 0.75rem', borderRadius: '999px' }}>
                ⭐ {shownRating.value}/5 · {shownRating.reviews} reseñas
              </span>
            )}
            {verifiedPartners > 0 && (
              <span style={{ background: 'rgba(255,255,255,0.15)', padding: '0.35rem 0.75rem', borderRadius: '999px' }}>
                👷 {verifiedPartners} profesionales verificados
              </span>
            )}
            <span style={{ background: 'rgba(255,255,255,0.15)', padding: '0.35rem 0.75rem', borderRadius: '999px' }}>
              💰 Desde ${priceFormatted} COP
            </span>
          </div>
        </div>
      </section>
      {embedded?.ok && <script id="service-data" type="application/json" dangerouslySetInnerHTML={{ __html: JSON.stringify(embedded.data).replace(/</g, '\\u003c') }} />}
      {children}
      {/* Rich server-rendered content block — ensures Google never sees a thin page */}
      <section style={{ background: '#f9fafb', borderTop: '1px solid #e5e7eb', padding: '2.5rem 1.5rem' }}>
        <div style={{ maxWidth: '900px', margin: '0 auto' }}>
          <h2 style={{ fontSize: '1.25rem', fontWeight: 700, color: '#111827', marginBottom: '1rem' }}>
            ¿Por qué contratar {service.name.toLowerCase()} con LoHaggo?
          </h2>
          <p style={{ color: '#374151', lineHeight: 1.7, marginBottom: '1.5rem' }}>
            En LoHaggo conectamos a clientes con profesionales de {service.name.toLowerCase()}.
            {' '}{verificationLong(trust)}
            {shownRating ? ' Las calificaciones que ves vienen de reseñas de reservas completadas.' : ''}
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem', marginBottom: '2rem' }}>
            {[
              { icon: '✅', title: 'Profesionales verificados', desc: trust.claims.trust_background_check ? verificationShort(trust) : 'Identidad verificada por nuestro equipo' },
              { icon: '💰', title: 'Precio transparente', desc: `Desde $${priceFormatted} COP` },
              ...(shownRating ? [{ icon: '⭐', title: `${shownRating.value}/5 calificación`, desc: `Basada en ${shownRating.reviews} reseñas reales` }] : []),
              { icon: '📅', title: 'Reserva en línea', desc: 'Sin llamadas ni esperas innecesarias' },
              { icon: '🔒', title: trust.claims.trust_online_payment_protection ? 'Pago protegido' : 'Pagas al terminar', desc: clientPayment(trust) },
              ...(coverage ? [{ icon: '📍', title: 'Cobertura', desc: coverage }] : []),
            ].map(item => (
              <div key={item.title} style={{ background: 'white', padding: '1rem', borderRadius: '8px', border: '1px solid #e5e7eb' }}>
                <div style={{ fontSize: '1.5rem', marginBottom: '0.5rem' }}>{item.icon}</div>
                <div style={{ fontWeight: 600, fontSize: '0.9rem', color: '#111827', marginBottom: '0.25rem' }}>{item.title}</div>
                <div style={{ fontSize: '0.8rem', color: '#6b7280' }}>{item.desc}</div>
              </div>
            ))}
          </div>
          {/* Answer first: the short, factual paragraph that search engines and AI assistants quote */}
          <p style={{ color: '#111827', lineHeight: 1.7, marginBottom: '1.25rem', fontSize: '1rem' }}>
            <strong>{trade ? `¿Cómo contratar un ${trade.toLowerCase()} en Medellín?` : `¿Cómo contratar ${service.name.toLowerCase()} en Medellín?`}</strong>{' '}
            En LoHaggo describes lo que necesitas{verifiedPartners > 0 ? ` y recibes propuestas con precio de socios verificados (hoy ${verifiedPartners} en ${service.category.name.toLowerCase()})` : ' y los socios verificados te envían su propuesta con precio'}, comparas y eliges.
            El precio de referencia parte desde ${priceFormatted} COP según el trabajo. {clientPayment(trust)}
            {guarantee(trust) ? ` ${guarantee(trust)}` : ''}
            {coverage ? ` Atendemos en ${coverage} y el Valle de Aburrá.` : ' Atendemos en Medellín y el Valle de Aburrá.'}
          </p>
          <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: '#111827', marginBottom: '0.75rem' }}>
            Sobre el servicio de {service.name.toLowerCase()} en Medellín
          </h2>
          <p style={{ color: '#374151', lineHeight: 1.7, marginBottom: '1rem' }}>
            {service.description}
            {verifiedPartners > 0 ? ` Contamos con ${verifiedPartners} profesionales verificados en la categoría ${service.category.name}.` : ''}
            {' '}Puedes reservar en línea y agendar para el día que prefieras.
          </p>
          <p style={{ color: '#374151', lineHeight: 1.7 }}>
            LoHaggo es una plataforma de servicios profesionales en Colombia. {verificationLong(trust)}
            {shownRating ? ' Las calificaciones son 100 % de clientes reales que ya usaron el servicio.' : ''}
          </p>
        </div>
      </section>
      {verifiedPartners > 0 && (
        <section className="border-t border-gray-100 bg-white px-4 py-10" aria-label={`Guía de ${service.name.toLowerCase()} en Medellín`}>
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(faqJsonLd(faq)) }} />
          <div className="mx-auto max-w-3xl">
            <HowItWorks serviceName={service.name} />
            <ZoneLinks title={`${service.name} por zona`} links={zoneLinks} />
            <FaqList items={faq} title={`Preguntas frecuentes sobre ${service.name.toLowerCase()}`} />
          </div>
        </section>
      )}
      {verifiedPartners > 0 && <ServiceLinksSection serviceId={service.id} serviceName={service.name} />}
      <RelatedGuides serviceName={[service.name, ...(RELATED_TOPICS[slug] ?? [])]} title={`Guías de ${service.name.toLowerCase()} y del hogar`} max={4} />
    </>
  )
}
