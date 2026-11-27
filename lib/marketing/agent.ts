import type Anthropic from '@anthropic-ai/sdk'
import { currentHashFor } from '@/lib/marketing/editorial-core'
import { healAccountIds } from '@/lib/marketing/reconnect'
import { preflightPost } from '@/lib/marketing/preflight'
import { readPublishOptions } from '@/lib/marketing/publish-options'
import type { MarketingAgent, MarketingCampaign, Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { callClaude, describeApiError, type CallResult, type Effort } from '@/lib/ai/anthropic'
import type { AiCallKind } from '@/lib/ai/calls'
import { checkWorkspaceBudget } from '@/lib/ai/limits'
import { periodOf } from '@/lib/ai/pricing'
import { getAiSettings, hasTextProvider } from '@/lib/ai/settings'
import type { MarketingChannel } from '@/lib/marketing/channel-rules'
import { SITE_URL, slugify } from '@/lib/marketing/seo'
import { sanitizeVariantInput, type VariantPatch } from '@/lib/marketing/input'
import { PublishValidationError, cancelScheduled, refreshPostStatus, schedulePost, validatePostForChannel, type Target } from '@/lib/marketing/publisher'
import { saveVariants, workspaceAccounts } from '@/lib/marketing/service'
import { addStillVideo, generateImages, getBrandKit, getImageSettings, importImage, importVideo, providerReady, searchPexels, searchPexelsVideos } from '@/lib/marketing/images'
import { servicePrompt } from '@/lib/marketing/images-core'
import { AGENT_CHANNELS, normalizeDomain, readAgentConfig, type AgentConfig, type AgentMode, type AgentSettings } from '@/lib/marketing/agent-input'
import { DEFAULT_REUSE } from '@/lib/marketing/library-core'
import { isAiSource } from '@/lib/marketing/media'
import { reuseForPiece, type LibraryPick } from '@/lib/marketing/library'
import {
  DIMENSIONS,
  DIMENSION_LABEL,
  addDays,
  applyRecommendations,
  applyUtmToText,
  bogota,
  budgetLevel,
  calendarGaps,
  dailyFormatGaps,
  sameDailyFormat,
  enforceDailyFormats,
  checkGuardrails,
  degradation,
  effectiveMode,
  isRepeat,
  learningStats,
  nextAgentState,
  parseDraft,
  parseIdeas,
  parseRetrospective,
  parseStrategy,
  pickSlot,
  pillarDeficit,
  postFeatures,
  slotPerformance,
  toolInput,
  withUtm,
  type AgentAction,
  type AgentState,
  type LearningStats,
  type PostDraft,
  type Recommendation,
  type Strategy,
  type UtmParams,
  variantFormat,
  aiImageCount,
  dailyShortfall,
  fillIdeas,
  isDailyFormat,
  isStoryFormat,
  outcomeOf,
  slotLane,
  watchdogDays,
  withWhatsappCta,
  WATCHDOG_RATIONALE,
} from '@/lib/marketing/agent-core'
import {
  DRAFT_TOOL,
  LEARN_TOOL,
  PLAN_TOOL,
  STRATEGY_TOOL,
  buildSystem,
  campaignBlock,
  draftTask,
  fillMaster,
  learnTask,
  momentBlock,
  planTask,
  strategyTask,
} from '@/lib/marketing/agent-prompt'
import { brandName, catalogFor, learningRows, momentFacts, plannedPieces, recentTopics, rejectionsFor, takenSlots } from '@/lib/marketing/agent-data'
import { agentUrl, notify, postUrl, type NoticeType } from '@/lib/marketing/agent-notices'
import { editorialGate, getEditorialSettings, hashOf, latestEditorAsks, loadReviewPost, reviewPass, saveReviewState, type PassResult, type ReviewEnv } from '@/lib/marketing/editorial'
import { gateReason, instructionsForAgent, nextReviewStep, type Instruction } from '@/lib/marketing/editorial-core'
import { defaultImageStyleConfig, resolveStyle } from '@/lib/marketing/image-styles'
import { upgradeOneStyleExample } from '@/lib/marketing/image-style-examples'
import { ARBITER_TOOL, REVIEW_MISSING_REASON, arbiterPrecheck, arbiterSystem, arbiterTask, isLinkParamAsk, parseArbiter, type ArbiterDecision } from '@/lib/marketing/arbiter-core'
import { overrideReview } from '@/lib/marketing/editorial-ops'
import { reviewApplies, type EditorialSettings } from '@/lib/marketing/editorial-rubric'
import { postNote, notesBlock } from '@/lib/agents/bus'
import { WEB_SEO_RULES, briefForIdea, briefText, seoGuidanceForPlanner } from '@/lib/seo/agent/marketing-bridge'

const logger = createLogger('marketing-agent')

const H = 3600_000
const DAY = 24 * H
/** Runs that call the model, per agent and 24 h, whatever the monthly budget says (6+ pieces a day need ~40). */
export const DAILY_AI_RUNS = 80
const PLAN_EVERY_MS = 6 * H
const LEARN_EVERY_MS = 7 * DAY
const LOCK_MS = 10 * 60_000
const MAX_IDEAS = 12
const MAX_DRAFTS_PER_CYCLE = 3
/** Share of slots used to try little-tested hours once the agent has data. */
const SLOT_EXPLORE = 0.2
/** Model calls of the agent run outside a chat: they may take minutes (the routes allow 300 s). */
const CALL_TIMEOUT_MS = 150_000
/** Room for thinking + the answer; one retry doubles the call's own budget up to this. */
const MAX_OUTPUT_TOKENS = 16_000
/** An idea not written this long after its day is dropped (its moment passed). */
const IDEA_STALE_MS = 2 * DAY

export class AgentError extends Error {}

export type Agent = MarketingAgent & { campaign: MarketingCampaign }

export const settingsOf = (a: MarketingAgent): AgentSettings => ({
  mode: a.mode as AgentMode,
  modeByChannel: (a.modeByChannel as AgentSettings['modeByChannel']) ?? null,
  optOutHours: a.optOutHours,
  trialPostsRemaining: a.trialPostsRemaining,
  monthlyBudgetUsd: a.monthlyBudgetUsd,
  confidenceThreshold: a.confidenceThreshold,
  exploreRatio: a.exploreRatio,
  horizonDays: a.horizonDays,
})
export const configOf = (a: MarketingAgent) => readAgentConfig(a.config)
export const strategyOf = (a: MarketingAgent) => (a.strategy as Strategy | null) ?? null
const enabledChannels = (c: AgentConfig) => AGENT_CHANNELS.filter((ch) => c.channels[ch].enabled)
const ownDomains = () => [normalizeDomain(SITE_URL) || 'lohaggo.com']
const noticeTarget = (a: Agent) => ({ id: a.id, workspaceId: a.workspaceId, email: configOf(a).notify.email })
const json = (v: unknown) => JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue
const fmt = (d: Date) => new Intl.DateTimeFormat('es-CO', { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Bogota' }).format(d)

/** Active agents per workspace: each spends up to its own budget, so their number is capped. */
export const MAX_ACTIVE_AGENTS = 5
/** On-demand retrospective at most this often (the cron does it weekly). */
export const MANUAL_LEARN_EVERY_MS = 24 * 3600_000

/**
 * One thing at a time per agent (the cron's cycle or a person's action that calls the model): the
 * budget checks read what was spent, so two paid calls must not run side by side. Null = busy.
 */
export async function withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T | null> {
  const now = new Date()
  const ourUntil = new Date(now.getTime() + 10 * 60_000)
  const lock = await prisma.marketingAgent.updateMany({ where: { id: agentId, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] }, data: { lockedUntil: ourUntil } })
  if (!lock.count) return null
  try {
    return await fn()
  } finally {
    // Only our own lock: if it expired and another run took it, that one keeps it
    await prisma.marketingAgent.updateMany({ where: { id: agentId, lockedUntil: ourUntil }, data: { lockedUntil: null } }).catch(() => null)
  }
}

export async function loadAgent(id: string) {
  return prisma.marketingAgent.findUnique({ where: { id }, include: { campaign: true } })
}

/** The mode that applies now for these channels (trial and degraded agents run in copilot). */
export function modeFor(a: MarketingAgent, channels: MarketingChannel[], opts: { ignoreTrial?: boolean } = {}) {
  const s = settingsOf(a)
  return effectiveMode(s.mode, s.modeByChannel, channels, { trialPostsRemaining: opts.ignoreTrial ? 0 : a.trialPostsRemaining, degradedReason: a.degradedReason })
}

// ─── Cost ───────────────────────────────────────────────────────────────────

const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))

/** What the agent spent this month (model calls and generated images of its runs). */
export async function agentSpend(agentId: string, now = new Date()) {
  const agg = await prisma.marketingAgentRun.aggregate({ where: { agentId, startedAt: { gte: monthStart(now) } }, _sum: { costUsd: true } })
  return agg._sum.costUsd ?? 0
}

class Meter {
  cost = 0
  tokensIn = 0
  tokensOut = 0
  model: string | null = null
  add(r: CallResult) {
    this.cost += r.costUsd
    this.tokensIn += r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens
    this.tokensOut += r.usage.outputTokens
    this.model = r.model
  }
  addFixed(usd: number) {
    this.cost += usd
  }
  get data() {
    return { costUsd: this.cost, tokensIn: this.tokensIn, tokensOut: this.tokensOut, model: this.model }
  }
}

/** Refuses before calling the model if any limit is reached: platform key, agent budget, workspace cap, daily runs. */
async function assertCanSpend(agent: Agent) {
  const settings = await getAiSettings()
  if (!hasTextProvider(settings)) throw new AgentError('La IA no está configurada (falta la clave de Anthropic u OpenAI en IA · Plataforma)')
  const spent = await agentSpend(agent.id)
  if (spent >= agent.monthlyBudgetUsd) throw new AgentError(`Presupuesto mensual del agente agotado ($${spent.toFixed(2)} de $${agent.monthlyBudgetUsd})`)
  const ws = await checkWorkspaceBudget(agent.workspaceId)
  if (ws.state === 'blocked') throw new AgentError(`Tope mensual de IA del workspace alcanzado (${ws.pct} %)`)
  // Review passes ride on a draft (at most maxRounds + 1 per piece): they do not use up the daily runs
  const today = await prisma.marketingAgentRun.count({ where: { agentId: agent.id, type: { not: 'review' }, startedAt: { gte: new Date(Date.now() - DAY) }, costUsd: { gt: 0 } } })
  if (today >= DAILY_AI_RUNS) throw new AgentError(`Límite diario del agente alcanzado (${DAILY_AI_RUNS} ejecuciones con IA en 24 h)`)
  return settings
}

type RunType = 'strategy' | 'plan' | 'draft' | 'schedule' | 'learn' | 'notice' | 'review'
type RunOutcome<T> = { ok: true; value: T; summary: string; skipped: boolean } | { ok: false; error: string }

/** Every step leaves a row: what it did and why, what it cost, or why it failed. */
async function withRun<T>(agent: Agent, type: RunType, input: unknown, fn: (m: Meter) => Promise<{ summary: string; value: T; output?: unknown; skipped?: boolean }>): Promise<RunOutcome<T>> {
  const run = await prisma.marketingAgentRun.create({ data: { agentId: agent.id, type, input: input == null ? undefined : json(input) } })
  const meter = new Meter()
  try {
    const r = await fn(meter)
    await prisma.marketingAgentRun.update({ where: { id: run.id }, data: { status: r.skipped ? 'skipped' : 'ok', summary: r.summary.slice(0, 1000), output: r.output == null ? undefined : json(r.output), ...meter.data, finishedAt: new Date() } })
    return { ok: true, value: r.value, summary: r.summary, skipped: Boolean(r.skipped) }
  } catch (err) {
    const message = err instanceof AgentError ? err.message : describeApiError(err)
    logger.warn('Agent run failed', { agentId: agent.id, type, message })
    await prisma.marketingAgentRun.update({ where: { id: run.id }, data: { status: 'error', error: message.slice(0, 1000), ...meter.data, finishedAt: new Date() } }).catch(() => null)
    return { ok: false, error: message }
  }
}

/**
 * One model call that must answer with `tool`. Adaptive thinking does not allow forcing the tool, so
 * the prompt asks for it and an answer without it is an error (nothing is created from free text).
 */
async function callTool(agent: Agent, model: string, p: { kind: AiCallKind; system: Anthropic.TextBlockParam[]; task: string; tool: Anthropic.Tool; maxTokens: number; effort: Effort }, meter: Meter) {
  let maxTokens = p.maxTokens
  for (let attempt = 0; ; attempt++) {
    let result: CallResult
    try {
      result = await callClaude(
        { model, system: p.system, messages: [{ role: 'user', content: p.task }], tools: [p.tool], maxTokens, effort: p.effort, timeoutMs: CALL_TIMEOUT_MS },
        { kind: p.kind, workspaceId: agent.workspaceId },
      )
    } catch (err) {
      throw new AgentError(describeApiError(err))
    }
    meter.add(result)
    if (result.message.stop_reason === 'refusal') throw new AgentError('El modelo no quiso hacer esta tarea')
    // Thinking counts against the limit: one more try with twice the room before giving up
    if (result.message.stop_reason === 'max_tokens') {
      if (attempt === 0 && maxTokens < MAX_OUTPUT_TOKENS) { maxTokens = Math.min(MAX_OUTPUT_TOKENS, maxTokens * 2); continue }
      throw new AgentError('La respuesta salió demasiado larga incluso con más espacio; inténtalo de nuevo')
    }
    const input = toolInput(result.message.content, p.tool.name)
    if (input === null) throw new AgentError('El modelo no entregó la respuesta en el formato pedido')
    return input
  }
}

async function promptContext(agent: Agent, now = new Date(), opts: { withStrategy?: boolean } = {}) {
  const config = configOf(agent)
  const settings = settingsOf(agent)
  const strategy = strategyOf(agent)
  const [brand, catalog, moment] = await Promise.all([brandName(agent.workspaceId), catalogFor(config), momentFacts(agent, config, now)])
  const facts = { brand, siteUrl: SITE_URL, objective: agent.campaign.objective, config, settings, effectiveMode: modeFor(agent, enabledChannels(config)) }
  const campaign = campaignBlock({ ...facts, campaignName: agent.campaign.name, campaignDescription: agent.campaign.description, strategy: opts.withStrategy === false || !agent.strategyApprovedAt ? null : strategy, catalog, now })
  return { config, settings, strategy, catalog, stats: moment.stats, system: buildSystem(fillMaster(facts), campaign, momentBlock(moment.facts)) }
}

// ─── Editorial review ───────────────────────────────────────────────────────

/** Why the agent may not spend now (same limits as assertCanSpend, without the daily count), or null. */
async function spendBlock(agent: Agent) {
  try {
    const settings = await getAiSettings()
    if (!hasTextProvider(settings)) return 'La IA no está configurada'
    const spent = await agentSpend(agent.id)
    if (spent >= agent.monthlyBudgetUsd) return `Presupuesto mensual del agente agotado ($${spent.toFixed(2)} de $${agent.monthlyBudgetUsd})`
    const ws = await checkWorkspaceBudget(agent.workspaceId)
    if (ws.state === 'blocked') return `Tope mensual de IA del workspace alcanzado (${ws.pct} %)`
    return null
  } catch (err) {
    return err instanceof Error ? err.message : 'No se pudo revisar el presupuesto'
  }
}

/** What the editor checks against for this agent's pieces: its campaign block (voice, offer, catalog, strategy). */
export async function reviewContextFor(agent: Agent, editorial: EditorialSettings, campaign?: string) {
  const config = configOf(agent)
  const [brand, catalog] = await Promise.all([brandName(agent.workspaceId), catalogFor(config)])
  const context = campaign ?? (await promptContext(agent)).system[1].text
  const treatment = editorial.treatment === 'tu' ? 'tú' as const : editorial.treatment === 'usted' ? 'usted' as const : config.audience.formal ? 'usted' as const : 'tú' as const
  return { brand: brand || 'la marca', treatment, context, protectedWords: [...catalog.services.map((x) => x.name), ...catalog.cities] }
}

/**
 * One review pass as a run of the agent: its cost counts in the agent's budget and shows in its activity.
 * A run that fails comes back as a failed pass: nothing goes out unreviewed.
 */
export async function agentReviewPass(agent: Agent, postId: string, editorial: EditorialSettings, base: Omit<ReviewEnv, 'canSpend' | 'onCost' | 'agentId' | 'workspaceId'>, opts: { round: number; previous?: Instruction[] | null; spellingOnly?: boolean }): Promise<PassResult> {
  const r = await withRun(agent, 'review', { postId, round: opts.round, trigger: base.trigger, spellingOnly: Boolean(opts.spellingOnly) }, async (meter) => {
    const pass = await reviewPass(postId, editorial, { ...base, workspaceId: agent.workspaceId, agentId: agent.id, canSpend: () => spendBlock(agent), onCost: (c) => meter.add(c) }, opts)
    const label = opts.spellingOnly ? 'Ortografía' : `Revisión${opts.round ? ` (ronda ${opts.round + 1})` : ''}`
    const verdict = { approved: 'aprobada', changes: 'pide cambios', rejected: 'rechazada', failed: 'no se pudo hacer' }[pass.status]
    return { summary: `${label}: ${opts.spellingOnly ? `${pass.corrections} corrección(es)` : verdict}${pass.score != null ? ` · ${pass.score}/10` : ''}${pass.corrections && !opts.spellingOnly ? ` · ${pass.corrections} corrección(es) de ortografía` : ''}${pass.error ? ` · ${pass.error}` : ''}`, value: pass, output: { status: pass.status, score: pass.score, instructions: pass.instructions } }
  })
  return r.ok ? r.value : { status: 'failed', score: null, instructions: [], corrections: 0, summary: r.error, error: r.error, costUsd: 0 }
}

/**
 * Before a person's approval or publication goes to the queue: when the review is mandatory and does not
 * cover these texts (never reviewed, failed, or edited since), it runs again. What the editor already held
 * and nobody changed stays held: the person edits it or approves it anyway.
 */
export async function ensureAgentReview(agent: Agent, postId: string, userId: string | null, trigger: ReviewEnv['trigger'] = 'publish'): Promise<{ ok: true } | { ok: false; message: string; status?: PassResult['status'] }> {
  const s = await getEditorialSettings(agent.workspaceId)
  const post = await loadReviewPost(postId)
  if (!post) return { ok: false, message: 'Publicación no encontrada' }
  const hash = currentHashFor(post.reviewHash, post)
  const reason = gateReason(s, post, hash)
  if (!reason) return { ok: true }
  if ((post.reviewStatus === 'changes' || post.reviewStatus === 'rejected') && post.reviewHash === hash) return { ok: false, message: `${reason}. Edítala o usa «Aprobar de todos modos».` }
  await prisma.marketingPost.update({ where: { id: postId }, data: { reviewStatus: 'pending' } })
  const pass = await agentReviewPass(agent, postId, s, { ...(await reviewContextFor(agent, s)), trigger, createdById: userId }, { round: 0 })
  await saveReviewState(postId, pass.status, { score: pass.score, rounds: 0 })
  if (pass.status === 'approved') return { ok: true }
  const detail = pass.status === 'failed' ? `la revisión no se pudo hacer (${pass.error})` : pass.status === 'rejected' ? `el editor la rechazó: ${pass.summary}` : `el editor pide cambios: ${pass.instructions.slice(0, 3).map((i) => i.change).join(' · ') || pass.summary}`
  return { ok: false, message: `No se programó: ${detail}`.slice(0, 900), status: pass.status }
}

/**
 * «Aplicar sugerencias»: the agent writes a new version with exactly what the editor asked in its last
 * review. The new version goes through the review again (with its rounds) and ends with a person, like
 * any version asked for.
 */
export async function applyEditorSuggestions(agent: Agent, postId: string) {
  const post = await prisma.marketingPost.findFirst({ where: { id: postId, agentId: agent.id }, select: { ideaId: true, status: true } })
  if (!post?.ideaId) throw new AgentError('Publicación no encontrada o sin idea del agente')
  if (['publishing', 'published', 'partial', 'archived'].includes(post.status)) throw new AgentError('Ya salió o está archivada: no se puede rehacer')
  const asks = await latestEditorAsks(postId)
  if (!asks) throw new AgentError('El editor no tiene cambios pendientes para esta pieza')
  return draftIdea(agent, post.ideaId, { postId, editorNotes: instructionsForAgent(asks) })
}

// ─── Strategy ───────────────────────────────────────────────────────────────

export async function generateStrategy(agent: Agent, instruction?: string | null) {
  return withRun(agent, 'strategy', { instruction: instruction ?? null }, async (meter) => {
    const ai = await assertCanSpend(agent)
    const ctx = await promptContext(agent, new Date(), { withStrategy: false })
    const ask = (task: string) => callTool(agent, ai.defaultModel, { kind: 'marketing_agent_strategy', system: ctx.system, task, tool: STRATEGY_TOOL, maxTokens: 8000, effort: 'high' }, meter)
    const task = strategyTask(instruction, strategyOf(agent))
    let input = await ask(task)
    let parsed = parseStrategy(input)
    // Claude sometimes leaves out a required field (the pillars): one more try that says which one was missing
    if (!parsed.ok) input = await ask(`${task}\nLa respuesta anterior estaba incompleta: ${parsed.errors.join('; ')}. Entrega TODOS los campos obligatorios, en especial pillars (de 3 a 5 pilares, cada uno con name, weight, description, services y angles) y kpi.`)
    if (!parsed.ok) parsed = parseStrategy(input)
    if (!parsed.ok) {
      const shape = input && typeof input === 'object' ? Object.entries(input as Record<string, unknown>).map(([k, v]) => `${k}:${Array.isArray(v) ? `lista(${v.length})` : typeof v}`).join(', ') : typeof input
      logger.warn('Strategy rejected', { errors: parsed.errors, shape })
      throw new AgentError(`La estrategia no es válida: ${parsed.errors.join(' · ')} (el modelo envió: ${shape || 'nada'})`)
    }
    const known = new Set(ctx.catalog.services.map((s) => s.name))
    for (const p of parsed.value.pillars) p.services = p.services.filter((s) => known.has(s))
    // A new proposal replaces the approved one only when the person approves it
    await prisma.marketingAgent.update({ where: { id: agent.id }, data: { strategy: json(parsed.value), strategyProposedAt: new Date(), strategyApprovedAt: null, strategyApprovedById: null } })
    await notify(noticeTarget(agent), { type: 'approval_needed', title: `Estrategia lista para revisar: ${agent.campaign.name}`, body: parsed.value.summary, url: agentUrl(agent.id), dedupeKey: `strategy:${agent.id}:${Date.now()}` })
    return { summary: `Estrategia con ${parsed.value.pillars.length} pilares: ${parsed.value.pillars.map((p) => `${p.name} ${p.weight} %`).join(', ')}`, value: parsed.value, output: parsed.value }
  })
}

// ─── Plan ───────────────────────────────────────────────────────────────────

export async function planIdeas(agent: Agent, now = new Date()) {
  return withRun(agent, 'plan', null, async (meter) => {
    const strategy = strategyOf(agent)
    if (!agent.strategyApprovedAt || !strategy) throw new AgentError('Falta aprobar la estrategia')
    const config = configOf(agent)
    const planned = await plannedPieces(agent.id, now, agent.horizonDays)
    // The campaign's last day bounds the plan (unless the agent runs always)
    const endsAt = config.alwaysOn ? null : agent.campaign.endsAt
    const gaps = calendarGaps({ now, horizonDays: agent.horizonDays, channels: config.channels, planned, days: config.schedule.days, endsAt })
    // Required formats per day (e.g. one reel a day): the nearest days first, as many as one plan can hold
    const dailyAll = dailyFormatGaps({ now, horizonDays: agent.horizonDays, channels: config.channels, planned, days: config.schedule.days, endsAt })
    // The nearest days of every required format fit in one plan (three formats share its ideas)
    const perFormat = Math.max(1, Math.floor((MAX_IDEAS - 2) / Math.max(1, dailyAll.length)))
    const daily = dailyAll.map((d) => ({ ...d, dates: d.dates.slice(0, perFormat) }))
    if (!gaps.length && !daily.length) {
      await prisma.marketingAgent.update({ where: { id: agent.id }, data: { lastPlannedAt: now } })
      return { summary: 'El calendario del horizonte ya está cubierto', value: 0, skipped: true }
    }
    const ai = await assertCanSpend(agent)
    const ctx = await promptContext(agent, now)
    const recent = await recentTopics(agent.id, now, config.schedule.repeatDays)
    const order = pillarDeficit(strategy.pillars, (await prisma.marketingIdea.findMany({ where: { agentId: agent.id, createdAt: { gte: new Date(now.getTime() - 30 * DAY) }, status: { not: 'rejected' } }, select: { pillar: true } })))
    const maxIdeas = Math.min(MAX_IDEAS, Math.max(0, ...gaps.map((g) => g.needed), ...daily.map((d) => d.dates.length)) + 2)
    // Daily formats may still be missing today: the plan can target it while there is time
    const fromDay = daily.some((d) => d.dates.includes(bogota(now).key)) ? bogota(now).key : addDays(bogota(now).key, 1)
    const toDay = bogota(new Date(Math.min(now.getTime() + agent.horizonDays * DAY, endsAt ? endsAt.getTime() : Infinity))).key
    const input = await callTool(agent, ai.defaultModel, {
      kind: 'marketing_agent_plan', system: ctx.system, tool: PLAN_TOOL, maxTokens: 7000, effort: 'medium',
      task: planTask({ gaps, daily, order, exploreCount: Math.round(maxIdeas * agent.exploreRatio), fromDay, toDay, maxIdeas, seo: [await seoGuidanceForPlanner(now), await notesBlock('marketing', { topics: ['seo_guidance', 'idea_request', 'alert'], limit: 6 })].filter(Boolean).join('\n\n') || null }),
    }, meter)
    const parsed = parseIdeas(input, { pillars: strategy.pillars.map((p) => p.name), channels: enabledChannels(config), services: ctx.catalog.services.map((s) => s.name), fromDay, toDay, max: maxIdeas, formats: { INSTAGRAM: config.channels.INSTAGRAM.formats, FACEBOOK: config.channels.FACEBOOK.formats, WEB: config.channels.WEB.formats } })
    if (!parsed.ok) throw new AgentError(parsed.errors.join(' · '))
    const quota = enforceDailyFormats(parsed.value.ideas, daily, enabledChannels(config))

    let proposed = 0
    let accepted = 0
    const repeats: string[] = []
    for (const idea of parsed.value.ideas) {
      const at = new Date(`${idea.targetDate}T12:00:00-05:00`)
      if (isRepeat({ service: idea.service, angle: idea.angle, at }, recent, config.schedule.repeatDays)) { repeats.push(idea.angle); continue }
      // Ideas: the trial period is about pieces, so a supervised agent in trial still accepts its own ideas
      const t = nextAgentState('new', 'idea_created', modeFor(agent, idea.channels, { ignoreTrial: true }))!
      const deficit = order.find((o) => o.pillar === idea.pillar)
      await prisma.marketingIdea.create({
        data: {
          agentId: agent.id, pillar: idea.pillar, service: idea.service, angle: idea.angle, hypothesis: idea.hypothesis || null, channels: idea.channels, formats: json(idea.formats),
          targetDate: at, slotHint: idea.slotHint, rationale: idea.rationale || null, explore: idea.explore,
          status: t.state === 'idea_proposed' ? 'proposed' : 'accepted',
          score: Math.round((idea.confidence + (deficit ? Math.max(0, deficit.target - deficit.actual) / 100 : 0)) * 100) / 100,
        },
      })
      recent.push({ service: idea.service, angle: idea.angle, at })
      if (t.state === 'idea_proposed') proposed++
      else accepted++
    }
    await prisma.marketingAgent.update({ where: { id: agent.id }, data: { lastPlannedAt: now } })
    if (proposed) await notify(noticeTarget(agent), { type: 'ideas', title: `${proposed} ${proposed === 1 ? 'idea nueva' : 'ideas nuevas'} por revisar: ${agent.campaign.name}`, body: 'Acéptalas o recházalas (con el motivo, así el agente aprende).', url: agentUrl(agent.id), dedupeKey: `ideas:${agent.id}:${bogota(now).key}:${now.getUTCHours()}` })
    const summary = [`${proposed + accepted} ideas`, quota.uncovered.length ? `sin cubrir: ${quota.uncovered.length} de formato diario` : '', proposed ? `${proposed} por revisar` : '', accepted ? `${accepted} aceptadas solas` : '', repeats.length ? `${repeats.length} descartadas por repetidas` : '', parsed.value.dropped.length ? `${parsed.value.dropped.length} inválidas` : ''].filter(Boolean).join(', ')
    return { summary, value: proposed + accepted, output: { gaps, daily, uncovered: quota.uncovered, dropped: parsed.value.dropped, repeats } }
  })
}

// ─── Draft ──────────────────────────────────────────────────────────────────

const postInclude = { variants: true, media: { orderBy: { position: 'asc' as const } } } satisfies Prisma.MarketingPostInclude

function ensureHashtags(text: string, tags: string[]) {
  const missing = tags.filter((t) => !new RegExp(`(^|\\s)${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`, 'i').test(text))
  return missing.length ? `${text.trimEnd()}\n${missing.join(' ')}` : text
}

/** The model's text into the post's channel variants, with UTM on our own links, bounded like any edit. */
async function writeDraft(postId: string, draft: PostDraft, channels: MarketingChannel[], utm: Omit<UtmParams, 'channel'>, config: AgentConfig, formats: Partial<Record<MarketingChannel, string>> = {}) {
  const own = ownDomains()
  const u = (channel: MarketingChannel) => ({ ...utm, channel })
  const patches: VariantPatch[] = []
  const safe = (raw: Record<string, unknown>) => {
    try { return sanitizeVariantInput(raw) } catch { return sanitizeVariantInput({ ...raw, linkUrl: null }) }
  }
  // Every piece leads to a conversation: a WhatsApp short link tagged with the post (inbox attribution reads it)
  const wa = `${SITE_URL}/w/post-${postId}`
  const cta = (channel: MarketingChannel, body: string) => (config.cta.whatsapp ? withWhatsappCta(channel, body, wa) : body)
  if (channels.includes('WEB') && draft.web) {
    patches.push(safe({
      channel: 'WEB', body: cta('WEB', applyUtmToText(draft.web.body, u('WEB'), own)), slug: slugify(draft.web.slug || draft.title), seoTitle: draft.web.seoTitle, seoDescription: draft.web.seoDescription,
      excerpt: draft.web.excerpt, tags: draft.web.tags, category: draft.web.category, aiGenerated: true,
    }))
  }
  // Reels and stories: the text on screen is drawn on the image or video (and reviewed like any text)
  const screen = draft.screen ? { storyText: draft.screen.text, ...(draft.screen.cta ? { storyCta: draft.screen.cta } : {}), renderText: true } : null
  const optionsFor = (format: string | null) => (format === 'reel' || format === 'story' ? screen : null)
  // A version already saved keeps its format (a person's change, or a carousel turned into a photo for lack of images)
  const [saved, images] = await Promise.all([
    prisma.marketingPostVariant.findMany({ where: { postId }, select: { channel: true, format: true } }),
    prisma.marketingMedia.count({ where: { postId, kind: 'image' } }),
  ])
  const savedFormat = (ch: MarketingChannel) => saved.find((v) => v.channel === ch)
  if (channels.includes('INSTAGRAM') && draft.instagram) {
    const kept = savedFormat('INSTAGRAM')
    let format = kept ? kept.format ?? draft.instagram.format : draft.instagram.format
    if (format === 'carousel' && kept && images < 2) format = 'feed'
    const body = format === 'story' ? '' : ensureHashtags(cta('INSTAGRAM', applyUtmToText(draft.instagram.caption, u('INSTAGRAM'), own)), config.voice.brandHashtags)
    patches.push(safe({ channel: 'INSTAGRAM', body, format, publishOptions: optionsFor(format), aiGenerated: true }))
  }
  if (channels.includes('FACEBOOK') && draft.facebook) {
    // Every piece leads to a request: the service's page (with UTM) and a WhatsApp short link tagged with the post
    const service = draft.service ? await prisma.service.findFirst({ where: { name: draft.service }, select: { slug: true } }).catch(() => null) : null
    const link = draft.facebook.link || (service?.slug ? `${SITE_URL}/servicios/${service.slug}` : null)
    const text = applyUtmToText(draft.facebook.text, u('FACEBOOK'), own)
    const keptFb = savedFormat('FACEBOOK')
    const format = keptFb ? keptFb.format : variantFormat('FACEBOOK', formats.FACEBOOK)
    // A story shows no text or link; a reel shows its text but not the link card
    const body = format === 'story' ? '' : cta('FACEBOOK', text)
    // «texto» and «enlace» go out without photos (the link shows its card); «foto» with them
    const fbOptions = format ? optionsFor(format) : formats.FACEBOOK === 'texto' || formats.FACEBOOK === 'enlace' ? { noMedia: true } : null
    patches.push(safe({ channel: 'FACEBOOK', body, format: format ?? 'post', publishOptions: fbOptions, linkUrl: link && !format && formats.FACEBOOK !== 'texto' ? withUtm(link, u('FACEBOOK'), own) : null, aiGenerated: true }))
  }
  await prisma.marketingPost.update({ where: { id: postId }, data: { title: draft.title.slice(0, 200), brief: draft.brief || null } })
  await saveVariants(postId, patches)
}

/**
 * Photos for the piece: the catalog service's name on Pexels (what the team asked for), or an AI image
 * if configured and within the per-post cap; the brand logo on top. Never throws: without an image
 * the piece fails validation for Instagram and goes to a person.
 */
async function attachImages(agent: Agent, config: AgentConfig, postId: string, draft: PostDraft, service: string | null, channels: MarketingChannel[], meter: Meter, opts: { preferLibrary?: boolean } = {}): Promise<{ source: string | null; error: string | null; style?: string | null; library?: LibraryPick[] }> {
  if (config.images.source === 'manual') return { source: null, error: null }
  if (await prisma.marketingMedia.count({ where: { postId } })) return { source: 'existing', error: null }
  const carousel = channels.includes('INSTAGRAM') && draft.instagram?.format === 'carousel'
  const n = carousel ? config.images.carouselSize ?? 2 : 1
  // Instagram, reels and stories want vertical photos; a Facebook-only regular post, horizontal
  const vertical = (await prisma.marketingPostVariant.findMany({ where: { postId, format: { in: ['reel', 'story'] } }, select: { id: true } })).length > 0
  const orientation = channels.includes('INSTAGRAM') || vertical ? 'portrait' as const : 'landscape' as const
  const brand = config.images.logo && Boolean((await getBrandKit(agent.workspaceId))?.logoPublicId)
  const alt = draft.image.alt || draft.title
  const configured = config.images.reuse ?? DEFAULT_REUSE
  // A piece the watchdog asked for reuses paid images first (unless the team said never)
  const reuse = opts.preferLibrary && configured.mode === 'fallback' ? { ...configured, mode: 'prefer' as const } : configured
  // Reuse from the resource library is the agent's configuration, never silent: the piece records which files it took
  const fromLibrary = async (why: string) => {
    const picks = await reuseForPiece({ workspaceId: agent.workspaceId, postId, service, orientation, n, afterDays: reuse.afterDays, brand, alt }).catch((err) => {
      logger.warn('Library reuse failed', { agentId: agent.id, postId, err: err instanceof Error ? err.message : err })
      return []
    })
    if (!picks.length) return null
    if (carousel && picks.length < 2) await saveVariants(postId, [{ channel: 'INSTAGRAM', format: 'feed' }])
    return { source: 'library', error: `${why}: ${picks.length === 1 ? 'una imagen' : `${picks.length} imágenes`} de la biblioteca sin uso en ${reuse.afterDays} días`, library: picks }
  }
  if (reuse.mode === 'prefer') {
    const got = await fromLibrary('Biblioteca primero (configuración del agente)')
    if (got) return got
  }
  // Why the AI images were not used (shown on the piece): Pexels is only the fallback
  let aiNote: string | null = null
  try {
    if (config.images.source === 'ai') {
      const s = await getImageSettings()
      const ready = providerReady(s)
      // Within the per-piece cap, as many AI images as fit (a carousel of 2 is still a carousel; 1 makes it a photo)
      const count = aiImageCount(n, config.budget.maxImageUsdPerPost, s.costPerImageUsd)
      if (!ready.ready) aiNote = `IA no disponible (${ready.reason}); se usaron fotos de Pexels`
      else if (count < 1) aiNote = `Una imagen con IA cuesta $${s.costPerImageUsd} y el tope por pieza es $${config.budget.maxImageUsdPerPost}; se usaron fotos de Pexels`
      else {
        try {
          const base = draft.image.prompt || servicePrompt(service || draft.title)
          // The look the agent chose for this piece (or the one the team fixed)
          const style = resolveStyle(config.images.styles ?? defaultImageStyleConfig(), draft.image.style)
          // A carousel with one scene per image when the model described them; otherwise n images of the same scene
          const slides = carousel ? (draft.image.slides ?? []).slice(0, count) : []
          const imgs = slides.length >= 2
            ? (await Promise.all(slides.map((sl) => generateImages({ workspaceId: agent.workspaceId, postId, prompt: `${sl}. ${base}`.slice(0, 1500), style: style?.prompt ?? null, orientation, n: 1, service })))).flat()
            : await generateImages({ workspaceId: agent.workspaceId, postId, prompt: base, style: style?.prompt ?? null, orientation, n: count, service })
          // The provider charges every generated image, also those whose upload failed
          meter.addFixed(s.costPerImageUsd * Math.max(imgs.length, slides.length >= 2 ? slides.length : count))
          for (const img of imgs) await importImage({ workspaceId: agent.workspaceId, postId, brand, candidate: { source: 'ai', url: img.fullUrl, publicId: img.publicId, width: img.width, height: img.height, bytes: img.bytes, alt, credit: img.credit } })
          if (carousel && imgs.length < 2) await saveVariants(postId, [{ channel: 'INSTAGRAM', format: 'feed' }])
          if (imgs.length) return { source: 'ai', error: count < n ? `Tope de imágenes por pieza: ${imgs.length} de ${n} con IA` : null, style: style?.id ?? null }
          aiNote = 'La IA no devolvió imágenes; se usaron fotos de Pexels'
        } catch (err) {
          logger.warn('AI image failed, using Pexels', { agentId: agent.id, err: err instanceof Error ? err.message : err })
          aiNote = `La IA falló (${(err instanceof Error ? err.message : 'error').slice(0, 160)}); se usaron fotos de Pexels`
        }
      }
      // AI failed or hit a limit: the library before Pexels
      if (aiNote && reuse.mode === 'fallback') {
        const got = await fromLibrary(aiNote.replace(/; se usaron fotos de Pexels$/, ''))
        if (got) return got
      }
    }
    const queries = Array.from(new Set([service, draft.image.query].filter((q): q is string => Boolean(q?.trim()))))
    const picked: Array<Awaited<ReturnType<typeof searchPexels>>['results'][number]> = []
    // Photos Instagram takes as they are first (4:5 to 1.91:1; Pexels "portrait" is often 9:16), closest to the target shape
    const target = orientation === 'portrait' ? 0.8 : 1.78
    const fits = (w: number | null, h: number | null) => (w && h ? w / h >= 0.79 && w / h <= 1.92 : false)
    const rank = (c: { width: number | null; height: number | null }) => (fits(c.width, c.height) ? 0 : 10) + Math.abs((c.width && c.height ? c.width / c.height : 1) - target)
    for (const q of queries) {
      if (picked.length >= n) break
      const { results } = await searchPexels(q, orientation, 1, 30)
      for (const r of [...results].sort((a, b) => rank(a) - rank(b))) if (picked.length < n && !picked.some((p) => p.id === r.id)) picked.push(r)
    }
    if (!picked.length) return { source: null, error: 'Pexels no devolvió fotos para este servicio' }
    for (const c of picked) {
      // Instagram: Pexels' CDN crops to 4:5 (its portrait photos are 2:3 or 9:16, which Instagram would pad with bars)
      const url = orientation === 'portrait' && !fits(c.width, c.height) ? `${c.fullUrl.split('?')[0]}?auto=compress&cs=tinysrgb&fit=crop&w=1600&h=2000` : c.fullUrl
      await importImage({ workspaceId: agent.workspaceId, postId, brand, candidate: { source: 'pexels', url, width: c.width, height: c.height, alt: c.alt || alt, credit: c.credit, creditUrl: c.creditUrl } })
    }
    // Fewer photos than a carousel needs: a single-image post instead of a validation error
    if (carousel && picked.length < 2) await saveVariants(postId, [{ channel: 'INSTAGRAM', format: 'feed' }])
    return { source: 'pexels', error: aiNote }
  } catch (err) {
    return { source: null, error: err instanceof Error ? err.message : 'No se pudo poner la imagen' }
  }
}

/**
 * Reels need a video: a vertical Pexels clip of the service, or the post's first photo animated. Then
 * each channel gets its own file: reels the video, the rest the photos (a story, the first photo).
 * Never throws: without a video the reel fails validation and goes to a person.
 */
async function attachVideoAndAssign(agent: Agent, postId: string, draft: PostDraft, service: string | null, imageSource: AgentConfig['images']['source']): Promise<{ source: string | null; error: string | null }> {
  const variants = await prisma.marketingPostVariant.findMany({ where: { postId }, select: { channel: true, format: true, mediaIds: true } })
  const media = await prisma.marketingMedia.findMany({ where: { postId }, orderBy: { position: 'asc' } })
  const images = media.filter((m) => m.kind === 'image')
  let video = media.find((m) => m.kind === 'video') ?? null
  let source: string | null = video ? 'existing' : null
  let error: string | null = null
  // Photos made with AI: the reel is that photo animated (stock clips only when there is no AI photo)
  const aiPhoto = images.find((m) => isAiSource(m.source))
  if (!video && aiPhoto && variants.some((v) => v.format === 'reel')) {
    try {
      video = await addStillVideo(postId, aiPhoto)
      source = 'foto con IA animada'
    } catch (err) {
      error = err instanceof Error ? err.message : 'No se pudo animar la foto'
    }
  }
  // «Las subo yo»: no stock clips; the person adds the video
  if (!video && imageSource !== 'manual' && variants.some((v) => v.format === 'reel')) {
    const queries = Array.from(new Set([draft.screen?.videoQuery, service, draft.image.query].filter((q): q is string => Boolean(q?.trim()))))
    for (const q of queries) {
      try {
        const found = await searchPexelsVideos(q)
        if (!found.length) continue
        // Vary the clip between pieces of the same service
        const pick = found[postId.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % Math.min(found.length, 5)]
        video = await importVideo({ workspaceId: agent.workspaceId, postId, candidate: pick, alt: draft.image.alt || draft.title })
        source = 'pexels-video'
        break
      } catch (err) {
        error = err instanceof Error ? err.message : 'No se pudo traer el clip'
        logger.warn('Pexels video failed', { agentId: agent.id, postId, err: error })
      }
    }
    if (!video && images[0]) {
      try {
        video = await addStillVideo(postId, images[0])
        source = 'foto animada'
        error = null
      } catch (err) {
        error = err instanceof Error ? err.message : 'No se pudo animar la foto'
      }
    }
  }
  const imageIds = images.map((m) => m.id)
  // Only versions without their own files yet: a new version keeps what a person chose
  const mediaIdsSet = new Set(media.map((m) => m.id))
  const patches: VariantPatch[] = variants
    .filter((v) => v.channel !== 'WEB' && !(v.mediaIds.length && v.mediaIds.every((id) => mediaIdsSet.has(id)) && (v.format !== 'reel' || v.mediaIds.some((id) => media.find((m) => m.id === id)?.kind === 'video'))))
    .map((v) => ({
      channel: v.channel as MarketingChannel,
      mediaIds: v.format === 'reel' ? (video ? [video.id] : []) : v.format === 'story' ? imageIds.slice(0, 1) : imageIds,
    }))
  if (patches.length) await saveVariants(postId, patches)
  return { source, error }
}

/** What the guardrails read of a version: its text and the text drawn on screen (reels and stories). */
function guardText(v: { body: string; publishOptions: unknown }) {
  const o = readPublishOptions(v.publishOptions)
  return [v.body, o.storyText, o.storyCta].filter(Boolean).join('\n\n')
}

function guardContext(config: AgentConfig, prices: number[], accounts: Array<{ name: string }>, confidence: number | null, threshold: number) {
  return {
    now: new Date(),
    promos: config.offer.promos,
    allowedTexts: [...config.offer.facts, config.offer.priceNotes, config.offer.valueProp, ...config.offer.differentiators],
    prices,
    bannedWords: config.voice.bannedWords,
    bannedTopics: config.voice.bannedTopics,
    ownDomains: ownDomains(),
    allowedDomains: config.offer.allowedDomains,
    allowedHandles: accounts.map((a) => a.name.replace(/^@/, '').trim()).filter((n) => /^[A-Za-z0-9._]+$/.test(n)),
    confidence,
    confidenceThreshold: threshold,
  }
}

/** Channel validation + guardrails on what is saved now. `fixable`: what a rewrite can solve (text, not the missing image). */
async function checkPost(agent: Agent, config: AgentConfig, prices: number[], postId: string, confidence: number | null) {
  const post = await prisma.marketingPost.findUniqueOrThrow({ where: { id: postId }, include: postInclude })
  const validation: string[] = []
  const fixable: string[] = []
  for (const v of post.variants) {
    const { validation: val } = validatePostForChannel(post, v.channel as MarketingChannel)
    for (const e of val?.errors ?? []) {
      const msg = `${v.channel}: ${e.message}`
      validation.push(msg)
      if (e.field !== 'media') fixable.push(msg)
    }
  }
  const accounts = (await workspaceAccounts(agent.workspaceId)).filter((a) => a.channel === 'INSTAGRAM')
  // The text on screen of reels and stories goes through the same guardrails as the captions
  const guard = checkGuardrails(post.variants.map((v) => ({ channel: v.channel as MarketingChannel, text: guardText(v), linkUrl: v.linkUrl })), guardContext(config, prices, accounts, confidence, agent.confidenceThreshold))
  const blocks = guard.issues.filter((i) => i.severity === 'block').map((i) => `${i.channel ? `${i.channel}: ` : ''}${i.message}`)
  return { post, ok: !validation.length && guard.ok, needsReview: guard.needsReview, validation, fixable: [...fixable, ...blocks], issues: guard.issues }
}

const postStatusFor = (state: AgentState) => (state === 'scheduled' ? 'approved' : state)

/**
 * Writes one accepted idea as a post (or a new version of an agent post), attaches images, validates,
 * gives the model one chance to fix what failed, and moves it on by the autonomy rules.
 */
/** One version as the model reads it back: each channel's text and, for reels and stories, the text on screen. */
function versionText(variants: Array<{ channel: string; body: string; publishOptions?: unknown }>) {
  return variants.map((v) => {
    const o = readPublishOptions(v.publishOptions)
    const screen = o.storyText ? `\n[Texto en pantalla: «${o.storyText}»${o.storyCta ? ` · llamada a la acción: «${o.storyCta}»` : ''}]` : ''
    return `${v.channel}:\n${v.body}${screen}`
  }).join('\n\n')
}

type ArbiterCase = import('@/lib/marketing/arbiter-core').ArbiterCase
type Arbitration = { decision: ArbiterDecision; reason: string; by: 'rules' | 'haggo'; transient?: boolean }

/** A decision that could not be made (AI down, no credit): not recorded, so the next cycle tries again */
const isTransientArbitration = (a: { reason?: string } | null | undefined) => Boolean(a?.reason?.startsWith('Haggo no pudo decidir'))

/**
 * The writer and the editor did not agree: Haggo decides (publish or discard) instead of leaving the
 * piece for a person. Only real blocks and pieces a person asked for go to a person.
 */
async function arbitratePiece(agent: Agent, postId: string, p: { editorStatus: ArbiterCase['editorStatus']; score: number | null; summary: string; risks: string[]; issues: Array<{ severity: string; message: string }>; requestedByPerson: boolean }, meter: Meter): Promise<Arbitration> {
  const editorial = await getEditorialSettings(agent.workspaceId)
  const blocks = p.issues.filter((i) => i.severity === 'block').map((i) => i.message)
  const pre = arbiterPrecheck({ editorStatus: p.editorStatus, score: p.score, minScore: editorial.minScore, blocks, requestedByPerson: p.requestedByPerson, reviewRequired: editorial.required && reviewApplies(editorial, 'agent') })
  // Without the mandatory review nothing is decided (not recorded: the review runs again first)
  if (pre?.reason === REVIEW_MISSING_REASON) return { ...pre, by: 'rules', transient: true }
  if (pre) return { ...pre, by: 'rules' }
  const post = await prisma.marketingPost.findUnique({ where: { id: postId }, select: { title: true, variants: { select: { channel: true, body: true, publishOptions: true } } } })
  if (!post) return { decision: 'human', reason: 'Publicación no encontrada', by: 'rules' }
  const asks = ((await latestEditorAsks(postId)) ?? []).map((i) => i.change).filter((c) => !isLinkParamAsk(c))
  try {
    const ai = await getAiSettings()
    const raw = await callTool(agent, ai.defaultModel, {
      kind: 'marketing_arbiter', system: [{ type: 'text', text: arbiterSystem((await brandName(agent.workspaceId)) || 'LoHaggo') }], tool: ARBITER_TOOL, maxTokens: 1500, effort: 'low',
      task: arbiterTask({ title: post.title, texts: versionText(post.variants).slice(0, 6000), editorSummary: p.summary.slice(0, 800), editorAsks: asks.slice(0, 6), score: p.score, minScore: editorial.minScore, writerRisks: p.risks.filter((r) => !isLinkParamAsk(r)).slice(0, 6), warnings: p.issues.filter((i) => i.severity !== 'block').map((i) => i.message).slice(0, 6) }),
    }, meter)
    const d = parseArbiter(raw)
    if (!d) return { decision: 'human', reason: 'Haggo no dio una decisión clara', by: 'haggo' }
    return { ...d, by: 'haggo' }
  } catch (err) {
    return { decision: 'human', reason: `Haggo no pudo decidir: ${err instanceof Error ? err.message : 'error'}`, by: 'haggo', transient: true }
  }
}

/** Haggo's decision applied: published pieces skip the editor's hold; discarded ones free their idea for another. */
async function applyArbitration(agent: Agent, postId: string, ideaId: string | null, a: Arbitration, mode: AgentMode) {
  if (a.transient) return { ok: false as const, message: a.reason }
  const current = await prisma.marketingPost.findUnique({ where: { id: postId }, select: { agentMeta: true, title: true } })
  const meta = { ...((current?.agentMeta as Record<string, unknown> | null) ?? {}), arbiter: { decision: a.decision, reason: a.reason, by: a.by, at: new Date().toISOString() }, editorPending: false }
  if (a.decision === 'publish') {
    await overrideReview(postId)
    await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'approved', approvedAt: new Date(), approvedById: null, agentMeta: json(meta) } })
    return schedulePiece(agent, postId, mode)
  }
  if (a.decision === 'discard') {
    await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'archived', rejectedReason: `Haggo la descartó: ${a.reason}`.slice(0, 500), agentMeta: json(meta) } })
    if (ideaId) await prisma.marketingIdea.update({ where: { id: ideaId }, data: { status: 'rejected', rejectedReason: `Haggo descartó la pieza: ${a.reason}`.slice(0, 500) } }).catch(() => null)
    return { ok: true as const, message: 'descartada' }
  }
  await prisma.marketingPost.update({ where: { id: postId }, data: { agentMeta: json(meta) } })
  return { ok: false as const, message: a.reason }
}

export async function draftIdea(agent: Agent, ideaId: string, opts: { instruction?: string | null; postId?: string | null; editorNotes?: string[] | null; deadline?: number } = {}) {
  return withRun(agent, 'draft', { ideaId, postId: opts.postId ?? null, instruction: opts.instruction ?? null, editorNotes: opts.editorNotes ?? null }, async (meter) => {
    const idea = await prisma.marketingIdea.findFirst({ where: { id: ideaId, agentId: agent.id } })
    if (!idea) throw new AgentError('Idea no encontrada')
    const existing = opts.postId ? await prisma.marketingPost.findFirst({ where: { id: opts.postId, agentId: agent.id }, include: { variants: true } }) : null
    if (!existing && idea.status !== 'accepted') throw new AgentError('La idea no está aceptada')
    const ai = await assertCanSpend(agent)
    const ctx = await promptContext(agent)
    const config = ctx.config
    const channels = existing
      ? existing.variants.map((v) => v.channel as MarketingChannel)
      : (idea.channels as MarketingChannel[]).filter((c) => config.channels[c]?.enabled)
    if (!channels.length) throw new AgentError('La idea no tiene canales activos en el agente')
    const ideaInfo = { pillar: idea.pillar, service: idea.service, angle: idea.angle, hypothesis: idea.hypothesis, channels, formats: (idea.formats as Partial<Record<MarketingChannel, string>> | null) ?? {}, rationale: idea.rationale }
    const previous = existing ? versionText(existing.variants) : null
    // The SEO agent's brief for this idea (or its short rules for any web piece): keyword, outline, FAQs, internal links
    const seoBrief = channels.includes('WEB') ? await briefForIdea(idea.id) : null
    const seoText = channels.includes('WEB') ? (seoBrief ? briefText(seoBrief) : WEB_SEO_RULES) : null
    // Time left in the cron: the optional rewrites are skipped when it runs short (a cut run duplicates work)
    const shortOnTime = () => opts.deadline != null && opts.deadline - Date.now() < 90_000
    const utmNote = 'Los enlaces a lohaggo.com escríbelos sin parámetros: la plataforma les añade el seguimiento de la campaña (UTM).'
    const ask = async (corrections: string[] | null, prev: string | null, editor: string[] | null = null) => callTool(agent, ai.defaultModel, {
      kind: 'marketing_agent_draft', system: ctx.system, tool: DRAFT_TOOL, maxTokens: channels.includes('WEB') ? 9000 : 4000, effort: 'medium',
      task: draftTask({ idea: ideaInfo, utmNote, instruction: opts.instruction, corrections, previous: prev, editor, seo: seoText, platformCta: config.cta.whatsapp }),
    }, meter)

    // A new version asked to apply the editor's last review starts from its asks
    const editorAsks = opts.editorNotes?.length ? opts.editorNotes : null
    let parsed = parseDraft(await ask(null, previous, editorAsks), channels, ideaInfo.formats)
    if (!parsed.ok) parsed = parseDraft(await ask(parsed.errors, previous, editorAsks), channels, ideaInfo.formats)
    if (!parsed.ok) throw new AgentError(`La pieza no vino completa: ${parsed.errors.join(' · ')}`)
    let draft = parsed.value

    if (existing && ['approved', 'scheduled'].includes(existing.status)) await cancelScheduled(existing.id)
    // A run cut before the end left a half-made draft of this idea: reuse it (and its images) instead of a second post
    const half = !existing && idea.postId ? await prisma.marketingPost.findFirst({ where: { id: idea.postId, agentId: agent.id, status: 'draft' } }) : null
    const post = existing ?? half ?? await prisma.marketingPost.create({
      data: { workspaceId: agent.workspaceId, campaignId: agent.campaignId, title: draft.title.slice(0, 200), brief: draft.brief || null, origin: 'agent', agentId: agent.id, ideaId: idea.id, pillar: idea.pillar, status: 'draft' },
    })
    if (!existing && !half) await prisma.marketingIdea.update({ where: { id: idea.id }, data: { postId: post.id } })
    const utm = { campaignSlug: slugify(agent.campaign.name, 40) || 'campana', postId: post.id }
    await writeDraft(post.id, draft, channels, utm, config, ideaInfo.formats)
    const service = draft.service && ctx.catalog.services.some((s) => s.name === draft.service) ? draft.service : idea.service
    const image = await attachImages(agent, config, post.id, draft, service, channels, meter, { preferLibrary: Boolean(idea.rationale?.startsWith(WATCHDOG_RATIONALE)) })
    const video = await attachVideoAndAssign(agent, post.id, draft, service, config.images.source)

    let check = await checkPost(agent, config, ctx.catalog.prices, post.id, draft.confidence)
    let corrected = false
    if (check.fixable.length && !shortOnTime()) {
      const current = versionText(check.post.variants)
      const again = parseDraft(await ask(check.fixable, current), channels, ideaInfo.formats)
      if (again.ok) {
        draft = again.value
        await writeDraft(post.id, draft, channels, utm, config, ideaInfo.formats)
        check = await checkPost(agent, config, ctx.catalog.prices, post.id, draft.confidence)
        corrected = true
      }
    }

    // Editorial review: proofreader + editor; while the editor asks changes and rounds are left, the agent rewrites
    const editorial = await getEditorialSettings(agent.workspaceId)
    let review: { status: PassResult['status']; score: number | null; rounds: number; summary: string; instructions: Instruction[] } | null = null
    if (check.ok && reviewApplies(editorial, 'agent')) {
      await prisma.marketingPost.update({ where: { id: post.id }, data: { reviewStatus: 'pending' } })
      const base = { ...(await reviewContextFor(agent, editorial, ctx.system[1].text)), trigger: 'agent' as const }
      let round = 0
      let pass = await agentReviewPass(agent, post.id, editorial, base, { round })
      while (pass.status !== 'failed' && !shortOnTime() && nextReviewStep(pass.status, round, editorial.maxRounds) === 'rewrite') {
        const saved = await prisma.marketingPostVariant.findMany({ where: { postId: post.id }, select: { channel: true, body: true, publishOptions: true } })
        const again = parseDraft(await ask(null, versionText(saved), instructionsForAgent(pass.instructions)), channels, ideaInfo.formats)
        if (!again.ok) break
        draft = again.value
        await writeDraft(post.id, draft, channels, utm, config, ideaInfo.formats)
        check = await checkPost(agent, config, ctx.catalog.prices, post.id, draft.confidence)
        round++
        if (!check.ok) break
        pass = await agentReviewPass(agent, post.id, editorial, base, { round, previous: pass.instructions })
      }
      review = { status: pass.status, score: pass.score, rounds: round, summary: pass.summary, instructions: pass.instructions }
      await saveReviewState(post.id, pass.status, { score: pass.score, rounds: round })
    }
    let heldByEditor = Boolean(review && review.status !== 'approved')

    const trial = !existing && agent.trialPostsRemaining > 0
    const mode = modeFor(agent, channels)
    // Writer and editor did not agree (or the rules flagged a warning): Haggo decides, not a person
    let arbitration: Arbitration | null = null
    if (check.ok && mode !== 'copilot' && (heldByEditor || check.needsReview)) {
      arbitration = await arbitratePiece(agent, post.id, { editorStatus: review?.status ?? 'approved', score: review?.score ?? null, summary: review?.summary ?? '', risks: draft.risks, issues: check.issues, requestedByPerson: Boolean(existing) }, meter)
      if (arbitration.decision === 'publish') { if (heldByEditor) await overrideReview(post.id); heldByEditor = false }
    }
    // A version a person asked for goes back to that person, whatever the mode
    const from: AgentState = existing ? 'review' : 'idea_accepted'
    const arbiterPublishes = arbitration?.decision === 'publish'
    const t = nextAgentState(from, 'drafted', mode, { valid: check.ok, needsReview: !arbiterPublishes && (check.needsReview || heldByEditor), trial })!
    const meta = {
      confidence: draft.confidence, risks: draft.risks, hypothesis: draft.hypothesis || idea.hypothesis, cta: draft.cta, rationale: idea.rationale, explore: idea.explore, service,
      imageSource: image.source, imageError: image.error, imageStyle: image.style ?? null, imageLibrary: image.library ?? null, videoSource: video.source, videoError: video.error, guardrails: check.issues, validation: check.validation, corrected, mode, instruction: opts.instruction ?? null,
      review: review ? { status: review.status, score: review.score, rounds: review.rounds, summary: review.summary.slice(0, 600) } : null,
      arbiter: arbitration && !arbitration.transient ? { decision: arbitration.decision, reason: arbitration.reason, by: arbitration.by, at: new Date().toISOString() } : null,
    }
    await prisma.marketingPost.update({
      where: { id: post.id },
      data: {
        status: postStatusFor(t.state), agentMeta: json(meta), rejectedReason: null,
        ...(t.state === 'scheduled' ? { approvedAt: new Date(), approvedById: null } : {}),
        features: json(postFeatures({ pillar: idea.pillar, service, explore: idea.explore, cta: draft.cta, imageSource: image.source, at: null, variants: check.post.variants.map((v) => ({ channel: v.channel as MarketingChannel, body: v.body, format: ideaInfo.formats[v.channel as MarketingChannel] ?? v.format })) })),
      },
    })
    if (arbitration?.decision === 'discard') {
      await applyArbitration(agent, post.id, idea.id, arbitration, mode)
      return { summary: `«${draft.title}» descartada por Haggo: ${arbitration.reason}`, value: post.id, output: { postId: post.id, state: 'archived', arbiter: arbitration, review } }
    }
    await runActions(agent, t.actions, { postId: post.id, ideaId: idea.id, title: draft.title, mode, problems: [...check.validation, ...check.issues.map((i) => i.message)], isNew: !existing })
    if (review && heldByEditor) {
      const why = review.status === 'failed' ? `La revisión no se pudo hacer: ${review.summary}` : review.status === 'rejected' ? `El editor la rechazó: ${review.summary}` : `El editor sigue pidiendo cambios tras ${review.rounds} ronda(s): ${review.instructions.slice(0, 3).map((i) => i.change).join(' · ') || review.summary}`
      await notify(noticeTarget(agent), { type: 'editorial_review', title: `El editor retuvo «${draft.title}»`, body: why.slice(0, 900), url: postUrl(post.id), postId: post.id, dedupeKey: `editorial:${post.id}:${bogota(new Date()).key}:${review.rounds}` })
    }

    const where = t.state === 'review' ? 'esperando aprobación' : t.state === 'draft' ? 'en borrador (necesita a una persona)' : 'programada'
    const reviewNote = review ? ` · revisión: ${review.status === 'approved' ? `aprobada${review.score != null ? ` ${review.score}/10` : ''}` : review.status === 'failed' ? 'no se pudo hacer' : review.status === 'rejected' ? 'rechazada' : 'pide cambios'}${review.rounds ? ` tras ${review.rounds} reescritura(s)` : ''}` : ''
    const arbiterNote = arbitration ? ` · Haggo: ${arbitration.decision === 'publish' ? 'publicar' : 'a una persona'} (${arbitration.reason})` : ''
    return { summary: `«${draft.title}» ${where}${corrected ? ' tras una corrección' : ''}${reviewNote}${arbiterNote}${image.error ? ` · imagen: ${image.error}` : ''}${video.source ? ` · video: ${video.source}` : video.error ? ` · video: ${video.error}` : ''}`, value: post.id, output: { postId: post.id, state: t.state, issues: check.issues, validation: check.validation, review } }
  })
}

/** Side effects of a transition. */
async function runActions(agent: Agent, actions: AgentAction[], p: { postId: string; ideaId: string | null; title: string; mode: AgentMode; problems: string[]; isNew: boolean; reason?: string | null }) {
  const target = noticeTarget(agent)
  for (const a of actions) {
    if (a === 'mark_idea_drafted' && p.ideaId) await prisma.marketingIdea.update({ where: { id: p.ideaId }, data: { status: 'drafted', postId: p.postId } })
    if (a === 'consume_trial') await prisma.marketingAgent.updateMany({ where: { id: agent.id, trialPostsRemaining: { gt: 0 } }, data: { trialPostsRemaining: { decrement: 1 } } })
    if (a === 'reject_idea' && p.ideaId) await prisma.marketingIdea.update({ where: { id: p.ideaId }, data: { status: 'rejected', rejectedReason: p.reason ?? null } }).catch(() => null)
    if (a === 'cancel_scheduled') await cancelScheduled(p.postId)
    if (a === 'schedule') await schedulePiece(agent, p.postId, p.mode)
    if (a === 'notify_approval' && p.isNew) await notify(target, { type: 'approval_needed', title: `Pieza por aprobar: «${p.title}»`, body: p.problems.length ? `Revisa: ${p.problems.slice(0, 3).join(' · ')}` : 'Revísala y apruébala, edítala o recházala con un motivo.', url: postUrl(p.postId), postId: p.postId, dedupeKey: `approval:${p.postId}` })
    if (a === 'notify_draft_problem') await notify(target, { type: 'failed', title: `Una pieza necesita ayuda: «${p.title}»`, body: p.problems.slice(0, 4).join(' · ') || 'No pasó las revisiones.', url: postUrl(p.postId), postId: p.postId, dedupeKey: `problem:${p.postId}:${bogota(new Date()).key}` })
  }
}

// ─── Schedule ───────────────────────────────────────────────────────────────

/**
 * Gives each channel of the post its time (pickSlot) and queues it for the existing worker. Supervised:
 * the post also gets its opt-out deadline and the team a notice. Guardrails run again here: nothing
 * reaches the queue without passing them, whoever approved it.
 */
export async function schedulePiece(agent: Agent, postId: string, mode: AgentMode, now = new Date()) {
  const config = configOf(agent)
  const post = await prisma.marketingPost.findUnique({ where: { id: postId }, include: postInclude })
  if (!post || post.agentId !== agent.id) return { ok: false as const, message: 'Publicación no encontrada' }
  const meta = (post.agentMeta as Record<string, unknown> | null) ?? {}
  // Nothing reaches the queue without a current editorial approval (when the review is mandatory)
  const held = await editorialGate(post)
  if (held) {
    await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'review', approvedAt: null, approvedById: null } })
    await notify(noticeTarget(agent), { type: 'editorial_review', title: `No se programó «${post.title}»`, body: held, url: postUrl(postId), postId, dedupeKey: `edgate:${postId}:${post.reviewHash ?? 'none'}:${post.reviewStatus ?? 'none'}` })
    return { ok: false as const, message: held }
  }
  const accounts = await workspaceAccounts(agent.workspaceId)
  const catalog = await catalogFor(config)
  const guard = checkGuardrails(post.variants.map((v) => ({ channel: v.channel as MarketingChannel, text: guardText(v), linkUrl: v.linkUrl })), guardContext(config, catalog.prices, accounts.filter((a) => a.channel === 'INSTAGRAM'), null, agent.confidenceThreshold))
  if (!guard.ok) {
    const problems = guard.issues.filter((i) => i.severity === 'block').map((i) => i.message)
    await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'draft', agentMeta: json({ ...meta, guardrails: guard.issues }) } })
    await notify(noticeTarget(agent), { type: 'failed', title: `No se programó «${post.title}»`, body: problems.join(' · '), url: postUrl(postId), postId, dedupeKey: `guard:${postId}:${bogota(now).key}` })
    return { ok: false as const, message: problems.join(' · ') }
  }

  const idea = post.ideaId ? await prisma.marketingIdea.findUnique({ where: { id: post.ideaId }, select: { targetDate: true } }) : null
  const target = idea?.targetDate && idea.targetDate.getTime() > now.getTime() ? new Date(`${bogota(idea.targetDate).key}T00:00:00-05:00`) : now
  const earliest = new Date(now.getTime() + (mode === 'supervised' ? (agent.optOutHours + 1) * H : 30 * 60_000))
  const horizonEnd = new Date(Math.max(target.getTime(), earliest.getTime()) + agent.horizonDays * DAY)
  const rows = await learningRows({ workspaceId: agent.workspaceId }, now)
  const slots: Array<{ channel: MarketingChannel; at: string; reason: string; kind: string }> = []
  const problems: string[] = []
  for (const v of post.variants) {
    const channel = v.channel as MarketingChannel
    const plan = config.channels[channel]
    let targets: Target[]
    if (channel === 'WEB') targets = [{ channel, connectionId: null }]
    else {
      const healthy = accounts.filter((a) => a.channel === channel && a.ok)
      const ids = healAccountIds(plan.accountIds, accounts.filter((a) => a.channel === channel).map((a) => a.id)).ids
      const chosen = ids.length ? healthy.filter((a) => ids.includes(a.id)) : healthy
      targets = chosen.map((a) => ({ channel, connectionId: a.id }))
    }
    if (!targets.length) { problems.push(`${channel}: no hay una cuenta que pueda publicar`); continue }
    // Stories in their own lane (they do not crowd the feed); required daily pieces may use the whole window
    const lane = slotLane(channel, v.format, plan, config.schedule)
    const taken = (await takenSlots(agent.workspaceId, channel, new Date(now.getTime() - 2 * DAY), new Date(horizonEnd.getTime() + DAY), postId)).filter((t) => isStoryFormat(t.format) === lane.story).map((t) => t.at)
    const perf = slotPerformance(rows, config.kpi, channel)
    const choice = pickSlot({
      channel, target, earliest, horizonEnd, smart: config.schedule.smart, allowedDays: config.schedule.days, windows: config.schedule.windows,
      quietFrom: config.schedule.quietFrom, quietTo: config.schedule.quietTo, minGapHours: lane.minGapHours, maxPerDay: lane.maxPerDay,
      taken, kpi: config.kpi, measured: perf.measured, performance: perf.performance, explore: SLOT_EXPLORE, random: Math.random(), fill: lane.fill,
    })
    if (!choice) { problems.push(`${channel}: no hay una franja libre en el horizonte`); continue }
    try {
      await schedulePost(postId, targets, choice.at, { keepOtherTargets: true })
      slots.push({ channel, at: choice.at.toISOString(), reason: choice.reason, kind: choice.kind })
    } catch (err) {
      problems.push(err instanceof PublishValidationError ? err.message : err instanceof Error ? err.message : 'No se pudo programar')
    }
  }
  if (!slots.length) {
    await prisma.marketingPost.update({ where: { id: postId }, data: { agentMeta: json({ ...meta, scheduleProblems: problems }) } })
    await notify(noticeTarget(agent), { type: 'failed', title: `No se pudo programar «${post.title}»`, body: problems.join(' · '), url: postUrl(postId), postId, dedupeKey: `noslot:${postId}:${bogota(now).key}` })
    return { ok: false as const, message: problems.join(' · ') }
  }
  const first = new Date(Math.min(...slots.map((s) => Date.parse(s.at))))
  const deadline = mode === 'supervised' ? new Date(first.getTime() - agent.optOutHours * H) : null
  const features = { ...((post.features as Record<string, unknown> | null) ?? {}), weekday: bogota(first).weekday, hour: bogota(first).hour }
  await prisma.marketingPost.update({ where: { id: postId }, data: { optOutDeadline: deadline, features: json(features), agentMeta: json({ ...meta, slots, scheduleProblems: problems, scheduledMode: mode }) } })
  if (deadline) {
    await notify(noticeTarget(agent), {
      type: 'opt_out_window', title: `Saldrá el ${fmt(first)}: «${post.title}»`,
      body: `Se publica sola si nadie la cancela o la edita antes del ${fmt(deadline)}.${problems.length ? ` Ojo: ${problems.join(' · ')}` : ''}`,
      url: postUrl(postId), postId, dedupeKey: `optout:${postId}:${first.toISOString()}`,
    })
  }
  return { ok: true as const, message: slots.map((s) => s.reason).join(' · '), slots }
}

// ─── People's decisions ─────────────────────────────────────────────────────

/**
 * A person approved an agent post (editor or agent screen): the editorial review runs again if it does
 * not cover these texts, then it gets its slots. Held by the review: back to «review» with the reason.
 */
export async function scheduleApproved(postId: string, userId: string | null = null) {
  const post = await prisma.marketingPost.findUnique({ where: { id: postId }, select: { agentId: true, status: true, agentMeta: true } })
  if (!post?.agentId || post.status !== 'approved') return null
  const agent = await loadAgent(post.agentId)
  if (!agent) return null
  const ready = await ensureAgentReview(agent, postId, userId)
  if (!ready.ok) {
    await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'review', approvedAt: null, approvedById: null } })
    return { ok: false as const, message: ready.message }
  }
  await prisma.marketingPost.update({ where: { id: postId }, data: { agentMeta: json({ ...((post.agentMeta as object | null) ?? {}), hold: false }) } })
  return schedulePiece(agent, postId, 'copilot')
}

export async function rejectPost(agent: Agent, postId: string, reason: string) {
  const post = await prisma.marketingPost.findFirst({ where: { id: postId, agentId: agent.id }, select: { id: true, status: true, ideaId: true, title: true } })
  if (!post) throw new AgentError('Publicación no encontrada')
  if (['published', 'partial', 'publishing'].includes(post.status)) throw new AgentError('Ya salió: no se puede rechazar')
  const t = nextAgentState(post.status === 'scheduled' ? 'scheduled' : (post.status as AgentState), post.status === 'scheduled' ? 'cancelled' : 'rejected', 'copilot', { discard: true })
  if (!t) throw new AgentError('No se puede rechazar en este estado')
  await prisma.marketingPost.update({ where: { id: postId }, data: { status: 'archived', rejectedReason: reason.slice(0, 500) } })
  await runActions(agent, t.actions.filter((a) => a !== 'record_rejection'), { postId, ideaId: post.ideaId, title: post.title, mode: 'copilot', problems: [], isNew: false, reason })
}

/** Supervised opt-out: out of the queue (kept approved, the agent will not reschedule it) or dropped. */
export async function cancelPost(agent: Agent, postId: string, discard: boolean, reason?: string | null) {
  const post = await prisma.marketingPost.findFirst({ where: { id: postId, agentId: agent.id }, select: { status: true, ideaId: true, title: true, agentMeta: true } })
  if (!post) throw new AgentError('Publicación no encontrada')
  const t = nextAgentState(post.status as AgentState, 'cancelled', 'copilot', { discard })
  if (!t) throw new AgentError('Solo se cancela lo que está programado')
  await cancelScheduled(postId)
  await prisma.marketingPost.update({
    where: { id: postId },
    data: { status: t.state === 'archived' ? 'archived' : 'approved', optOutDeadline: null, rejectedReason: discard ? reason?.slice(0, 500) || 'Cancelada antes de salir' : null, agentMeta: json({ ...((post.agentMeta as object) ?? {}), hold: !discard }) },
  })
  if (discard && post.ideaId) await prisma.marketingIdea.update({ where: { id: post.ideaId }, data: { status: 'rejected', rejectedReason: reason?.slice(0, 500) || 'Cancelada antes de salir' } }).catch(() => null)
}

export async function decideIdeas(agent: Agent, ids: string[], decision: 'accept' | 'reject', userId: string, reason?: string | null) {
  const ideas = await prisma.marketingIdea.findMany({ where: { id: { in: ids.slice(0, 50) }, agentId: agent.id } })
  let changed = 0
  for (const idea of ideas) {
    const t = nextAgentState(idea.status === 'proposed' ? 'idea_proposed' : idea.status === 'accepted' ? 'idea_accepted' : 'idea_drafted', decision === 'accept' ? 'idea_accepted' : 'idea_rejected', 'copilot')
    if (!t) continue
    await prisma.marketingIdea.update({ where: { id: idea.id }, data: { status: t.state === 'idea_accepted' ? 'accepted' : 'rejected', rejectedReason: decision === 'reject' ? reason?.slice(0, 500) || null : null, decidedById: userId, decidedAt: new Date() } })
    changed++
  }
  return changed
}

/** Kill switch: nothing of the agent stays queued; drafts, reviews and published posts are untouched. */
export async function pauseAgent(agentId: string) {
  await prisma.marketingAgent.update({ where: { id: agentId }, data: { status: 'paused' } })
  const queued = await prisma.marketingPost.findMany({ where: { agentId, status: 'scheduled' }, select: { id: true } })
  for (const p of queued) {
    const t = nextAgentState('scheduled', 'paused', 'copilot')!
    if (t.actions.includes('cancel_scheduled')) await cancelScheduled(p.id)
    await prisma.marketingPost.update({ where: { id: p.id }, data: { optOutDeadline: null } })
  }
  return queued.length
}

// ─── Learn ──────────────────────────────────────────────────────────────────

function statsTable(stats: LearningStats) {
  const lines = DIMENSIONS.map((d) => {
    const items = stats.byDimension[d]
    return items.length ? `${DIMENSION_LABEL[d]}: ${items.slice(0, 6).map((x) => `${x.value} ${x.smoothedLift.toFixed(2)}× (${x.n}${x.lowData ? ', pocos datos' : ''})`).join('; ')}` : ''
  }).filter(Boolean)
  const best = stats.best.map((p) => `${p.title} ${p.lift.toFixed(2)}×`).join('; ')
  const worst = stats.worst.map((p) => `${p.title} ${p.lift.toFixed(2)}×`).join('; ')
  const rej = stats.rejections.byReason.map((r) => `${r.reason} (${r.n})`).join('; ')
  const out = (xs: LearningStats['outcomes']['byFormat']) => xs.map((x) => `${x.value}: ${x.conversations} conversaciones, ${x.requests} solicitudes, ${x.bookings} reservas (${x.n} envíos)`).join('; ')
  const fmtOut = out(stats.outcomes.byFormat)
  const svcOut = out(stats.outcomes.byService)
  return [
    ...lines, best ? `Mejores: ${best}` : '', worst ? `Peores: ${worst}` : '',
    `Lo que trajo clientes por formato: ${fmtOut || 'ningún formato trajo conversaciones ni solicitudes todavía'}`,
    `Lo que trajo clientes por tema (servicio): ${svcOut || 'ningún tema trajo conversaciones ni solicitudes todavía'}`,
    rej ? `Motivos de rechazo: ${rej}` : '',
  ].filter(Boolean).join('\n')
}

/** Weekly retrospective. In autopilot its recommendations apply within the limits; otherwise they wait for a person. */
export async function learn(agent: Agent, now = new Date()) {
  return withRun(agent, 'learn', null, async (meter) => {
    const config = configOf(agent)
    const rows = await learningRows({ agentId: agent.id }, now)
    if (rows.length < 3) {
      await prisma.marketingAgent.update({ where: { id: agent.id }, data: { lastLearnedAt: now } })
      return { summary: `Aún no hay suficientes resultados: ${rows.length} envíos con 48 h medidos (hacen falta 3)`, value: null, skipped: true }
    }
    const ai = await assertCanSpend(agent)
    const stats = learningStats(rows, config.kpi, await rejectionsFor(agent.id, now), { outcomeWeight: config.learning.outcomeWeight })
    const ctx = await promptContext(agent, now)
    const from = agent.lastLearnedAt ?? rows[rows.length - 1].publishedAt
    const input = await callTool(agent, ai.defaultModel, {
      kind: 'marketing_agent_learn', system: ctx.system, tool: LEARN_TOOL, maxTokens: 5000, effort: 'medium',
      task: learnTask({ from: bogota(from).key, to: bogota(now).key, table: statsTable(stats), outcomeWeight: config.learning.outcomeWeight }),
    }, meter)
    const parsed = parseRetrospective(input)
    if (!parsed.ok) throw new AgentError(parsed.errors.join(' · '))
    const strategy = strategyOf(agent)
    // Applied alone only when the agent really acts alone now (not in its trial or per-channel copilot)
    const auto = modeFor(agent, enabledChannels(configOf(agent))) === 'autopilot' && !agent.degradedReason && strategy
    const applied = auto ? applyRecommendations(config, strategy!, parsed.value.recommendations) : null
    if (applied) await prisma.marketingAgent.update({ where: { id: agent.id }, data: { config: json(applied.config), strategy: json(applied.strategy) } })
    const learning = await prisma.marketingAgentLearning.create({
      data: {
        agentId: agent.id, periodStart: from, periodEnd: now, sampleSize: rows.length, metricsByDimension: json(stats),
        insights: parsed.value.insights.map((i) => `- ${i}`).join('\n'), recommendations: json(parsed.value.recommendations),
        applied: Boolean(applied), appliedAt: applied ? now : null,
      },
    })
    await prisma.marketingAgent.update({ where: { id: agent.id }, data: { lastLearnedAt: now } })
    await notify(noticeTarget(agent), {
      type: 'learning', title: `Lo que aprendió el agente esta semana: ${agent.campaign.name}`,
      body: `${parsed.value.insights.slice(0, 3).join('\n')}${applied ? `\nAplicado: ${applied.applied.join('; ') || 'nada que cambiar'}` : parsed.value.recommendations.length ? '\nHay recomendaciones esperando tu aprobación.' : ''}`,
      url: agentUrl(agent.id), dedupeKey: `learning:${learning.id}`,
    })
    // What worked this week goes to the SEO agent (and to Haggo's board): same topics and words across blog and networks
    await postNote({
      fromAgent: 'marketing', fromRef: agent.id, toAgent: 'seo', topic: 'learning', kind: 'insight',
      title: `Lo que funcionó en ${agent.campaign.name} esta semana`, body: parsed.value.insights.slice(0, 4).join(' | '), dedupeKey: `learning:${learning.id}`, ttlDays: 21,
    }).catch(() => null)
    return { summary: `${parsed.value.insights.length} hallazgos y ${parsed.value.recommendations.length} recomendaciones${applied ? ` (${applied.applied.length} aplicadas)` : ''}`, value: learning.id, output: { applied: applied?.applied ?? [], skipped: applied?.skipped ?? [] } }
  })
}

/** A person approves a retrospective's recommendations (copilot and supervised). */
export async function applyLearning(agent: Agent, learningId: string, userId: string) {
  const learning = await prisma.marketingAgentLearning.findFirst({ where: { id: learningId, agentId: agent.id } })
  if (!learning) throw new AgentError('Aprendizaje no encontrado')
  if (learning.applied) throw new AgentError('Ya se aplicó')
  const strategy = strategyOf(agent)
  if (!strategy) throw new AgentError('El agente no tiene estrategia')
  const r = applyRecommendations(configOf(agent), strategy, (learning.recommendations as Recommendation[]) ?? [])
  await prisma.$transaction([
    prisma.marketingAgent.update({ where: { id: agent.id }, data: { config: json(r.config), strategy: json(r.strategy) } }),
    prisma.marketingAgentLearning.update({ where: { id: learning.id }, data: { applied: true, appliedAt: new Date(), appliedById: userId } }),
  ])
  return r
}

// ─── The cycle ──────────────────────────────────────────────────────────────

/** Budget, workspace cap and the accounts it publishes with: forced to copilot while any fails. */
async function refreshDegradation(agent: Agent, now: Date) {
  const config = configOf(agent)
  const [spent, ws, accounts] = await Promise.all([agentSpend(agent.id, now), checkWorkspaceBudget(agent.workspaceId), workspaceAccounts(agent.workspaceId)])
  const idsFor = (ch: 'FACEBOOK' | 'INSTAGRAM') => healAccountIds(config.channels[ch].accountIds, accounts.filter((a) => a.channel === ch).map((a) => a.id))
  const chosen = accounts.filter((a) => config.channels[a.channel].enabled && (!idsFor(a.channel).ids.length || idsFor(a.channel).ids.includes(a.id)))
  // A chosen account that was disconnected (and cannot be matched to the only one left) must not fail silently
  const lost = (['FACEBOOK', 'INSTAGRAM'] as const).filter((ch) => config.channels[ch].enabled && idsFor(ch).stale && !idsFor(ch).healed).map((ch) => (ch === 'INSTAGRAM' ? 'Instagram' : 'Facebook'))
  const broken = [...chosen.filter((a) => !a.ok).map((a) => a.name), ...lost.map((n) => `cuenta de ${n} desconectada (elígela de nuevo en el agente)`)]
  const reason = degradation({ agentBudget: { spentUsd: spent, capUsd: agent.monthlyBudgetUsd }, workspaceBlocked: ws.state === 'blocked', brokenAccounts: broken })
  const level = budgetLevel(spent, agent.monthlyBudgetUsd)
  const target = noticeTarget(agent)
  if (level !== 'ok') {
    await notify(target, {
      type: 'budget', title: level === 'blocked' ? `El agente agotó su presupuesto del mes: ${agent.campaign.name}` : `El agente usó el 80 % de su presupuesto: ${agent.campaign.name}`,
      body: `Lleva $${spent.toFixed(2)} de $${agent.monthlyBudgetUsd.toFixed(2)} este mes.${level === 'blocked' ? ' Deja de redactar hasta el próximo mes o hasta que subas el presupuesto.' : ''}`,
      url: agentUrl(agent.id), dedupeKey: `budget:${agent.id}:${periodOf(now)}:${level}`,
    })
  }
  if (reason !== agent.degradedReason) {
    await prisma.marketingAgent.update({ where: { id: agent.id }, data: { degradedReason: reason } })
    agent.degradedReason = reason
    const kind: NoticeType = 'degraded'
    if (reason) await notify(target, { type: kind, title: `El agente pasó a copiloto: ${agent.campaign.name}`, body: `${reason}. Mientras tanto, cada pieza espera tu aprobación.`, url: agentUrl(agent.id), dedupeKey: `degraded:${agent.id}:${bogota(now).key}:${reason.slice(0, 40)}` })
    else await notify(target, { type: kind, title: `El agente volvió a su modo: ${agent.campaign.name}`, body: 'Se resolvió lo que lo tenía en copiloto.', url: agentUrl(agent.id) })
  }
  return { reason, level, wsBlocked: ws.state === 'blocked' }
}

/**
 * Re-checks the degradation of the workspace's active agents now (not at their next cycle): after an
 * account is diagnosed back to working, an agent forced to copilot by it returns to its mode at once.
 */
export async function refreshWorkspaceAgents(workspaceId: string, now = new Date()) {
  const ids = await prisma.marketingAgent.findMany({ where: { workspaceId, status: 'active' }, select: { id: true } })
  for (const { id } of ids) {
    const agent = await loadAgent(id).catch(() => null)
    if (agent) await refreshDegradation(agent, now).catch((err) => logger.warn('Degradation refresh failed', { agentId: id, err: err instanceof Error ? err.message : err }))
  }
}

/** Outcome notices for the agent's posts that finished publishing. */
async function outcomeNotices(agent: Agent) {
  const done = await prisma.marketingPost.findMany({ where: { agentId: agent.id, status: { in: ['published', 'partial', 'failed'] }, agentNoticeSentAt: null }, select: { id: true, title: true, status: true, publications: { where: { status: 'failed' }, select: { lastError: true }, take: 1 } }, take: 20 })
  for (const p of done) {
    const failed = p.status !== 'published'
    await notify(noticeTarget(agent), {
      type: failed ? 'failed' : 'published', title: failed ? `Falló al publicar «${p.title}»` : `Publicada: «${p.title}»`,
      body: failed ? p.publications[0]?.lastError ?? 'Revisa los envíos.' : null, url: postUrl(p.id), postId: p.id, dedupeKey: `outcome:${p.id}`,
    })
    await prisma.marketingPost.update({ where: { id: p.id }, data: { agentNoticeSentAt: new Date() } })
  }
}

/**
 * One pass of an active agent (cron every 30 min): notices, queue what people approved, drop stale
 * ideas, plan when the calendar has gaps, write what is due, learn weekly. Locked per agent; stops
 * calling the model when the time budget is short.
 */
export async function runAgentCycle(agentId: string, deadline = Date.now() + 240_000, now = new Date()) {
  const lock = await prisma.marketingAgent.updateMany({ where: { id: agentId, OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }] }, data: { lockedUntil: new Date(now.getTime() + LOCK_MS) } })
  if (!lock.count) return { agentId, skipped: 'locked' }
  const report: string[] = []
  try {
    const agent = await loadAgent(agentId)
    if (!agent || agent.status !== 'active') return { agentId, skipped: 'inactive' }
    const config = configOf(agent)
    if (agent.campaign.endsAt && agent.campaign.endsAt.getTime() < now.getTime() && !config.alwaysOn) {
      await pauseAgent(agent.id)
      await prisma.marketingAgent.update({ where: { id: agent.id }, data: { status: 'finished' } })
      await notify(noticeTarget(agent), { type: 'learning', title: `La campaña terminó: ${agent.campaign.name}`, body: 'El agente se detuvo. Revisa sus resultados en Publicaciones → Resultados.', url: agentUrl(agent.id), dedupeKey: `finished:${agent.id}` })
      return { agentId, finished: true }
    }
    const deg = await refreshDegradation(agent, now)
    await outcomeNotices(agent)

    // Approved but not queued: a person approved it (copilot timing), or the agent did and scheduling
    // failed (it keeps its mode, unless the agent is now in copilot: then a person must approve it)
    const approved = await prisma.marketingPost.findMany({ where: { agentId: agent.id, status: 'approved', publications: { none: { status: 'scheduled' } } }, select: { id: true, title: true, agentMeta: true, approvedById: true, approvedAt: true, variants: { select: { channel: true } } }, take: 10 })
    for (const p of approved) {
      if ((p.agentMeta as { hold?: boolean } | null)?.hold) continue
      // Approved minutes ago: the approval itself is scheduling it (two schedulers would queue it twice)
      if (p.approvedAt && now.getTime() - p.approvedAt.getTime() < 3 * 60_000) continue
      let mode: AgentMode = 'copilot'
      if (!p.approvedById) {
        mode = modeFor(agent, p.variants.map((v) => v.channel as MarketingChannel))
        if (mode === 'copilot') {
          await prisma.marketingPost.update({ where: { id: p.id }, data: { status: 'review', approvedAt: null } })
          await runActions(agent, ['notify_approval'], { postId: p.id, ideaId: null, title: p.title, mode, problems: [], isNew: true })
          continue
        }
      }
      const r = await schedulePiece(agent, p.id, mode, now)
      report.push(`programar ${p.id}: ${r.ok ? 'ok' : r.message}`)
    }

    const stale = await prisma.marketingIdea.updateMany({ where: { agentId: agent.id, status: { in: ['proposed', 'accepted'] }, targetDate: { lt: new Date(now.getTime() - IDEA_STALE_MS) } }, data: { status: 'discarded', rejectedReason: 'Pasó su fecha sin redactarse' } })
    if (stale.count) report.push(`${stale.count} ideas vencidas`)

    const aiAllowed = agent.strategyApprovedAt && deg.level !== 'blocked' && !deg.wsBlocked
    if (!aiAllowed) return { agentId, report, ai: false }
    const timeLeft = () => deadline - Date.now()

    // Queued pieces the mandatory review does not cover (queued before it existed, a failed review, or
    // edited since): reviewed before their time; if the editor does not approve, back to a person
    // A review or a run cut by the cron's time limit must not stay «in progress» forever
    await prisma.marketingPost.updateMany({ where: { agentId: agent.id, reviewStatus: 'pending', updatedAt: { lt: new Date(now.getTime() - 15 * 60_000) } }, data: { reviewStatus: 'failed' } })
    await prisma.marketingAgentRun.updateMany({ where: { agentId: agent.id, status: 'running', startedAt: { lt: new Date(now.getTime() - 10 * 60_000) } }, data: { status: 'error', error: 'Se cortó por el límite de tiempo antes de terminar', finishedAt: now } })
    const editorial = await getEditorialSettings(agent.workspaceId)
    if (editorial.required && reviewApplies(editorial, 'agent')) {
      const pending = await prisma.marketingPost.findMany({
        where: {
          agentId: agent.id,
          // Queued, or partly out with channels still queued (e.g. the blog days after Instagram)
          OR: [{ status: { in: ['scheduled', 'approved'] } }, { status: { in: ['partial', 'publishing'] }, publications: { some: { status: 'scheduled' }, none: { status: { in: ['publishing', 'processing'] } } } }],
          AND: [{ OR: [{ reviewStatus: null }, { reviewStatus: { notIn: ['approved', 'overridden', 'pending'] } }] }],
        },
        orderBy: { scheduledAt: 'asc' }, take: 2, select: { id: true, title: true, status: true },
      })
      for (const p of pending) {
        if (timeLeft() < 150_000) break
        const r = await ensureAgentReview(agent, p.id, null, 'agent')
        if (r.ok) {
          if (p.status === 'publishing') await refreshPostStatus(p.id)
          report.push(`revisión ${p.id}: aprobada`)
          continue
        }
        // Changes asked: the agent applies them in a later step (below); a rejection or a failed review waits for a person
        // Partly out: rewriting would not change what is already live; only the queued channels stop
        const partlyOut = p.status === 'partial' || p.status === 'publishing'
        const willRewrite = r.status === 'changes' && !partlyOut
        const current = await prisma.marketingPost.findUnique({ where: { id: p.id }, select: { agentMeta: true } })
        await prisma.marketingPublication.updateMany({ where: { postId: p.id, status: 'scheduled' }, data: { status: 'cancelled', lastError: 'La revisión editorial no la aprobó' } })
        if (partlyOut) {
          await refreshPostStatus(p.id)
          await notify(noticeTarget(agent), { type: 'editorial_review', title: `El editor frenó lo que faltaba de «${p.title}»`, body: `Lo ya publicado sigue igual; los canales pendientes no salen. ${r.message}`.slice(0, 900), url: postUrl(p.id), postId: p.id, dedupeKey: `edqueue:${p.id}:${bogota(now).key}` })
          report.push(`revisión ${p.id}: pendientes frenados`)
          continue
        }
        await prisma.marketingPost.update({ where: { id: p.id }, data: { status: 'review', approvedAt: null, approvedById: null, scheduledAt: null, agentMeta: json({ ...((current?.agentMeta as object | null) ?? {}), editorPending: willRewrite }) } })
        await notify(noticeTarget(agent), { type: 'editorial_review', title: `El editor retuvo «${p.title}»`, body: `${r.message}${willRewrite ? ' El agente la reescribirá con esos pedidos y te la dejará para aprobar.' : ''}`.slice(0, 900), url: postUrl(p.id), postId: p.id, dedupeKey: `edqueue:${p.id}:${bogota(now).key}` })
        report.push(`revisión ${p.id}: retenida`)
      }
      // Held from the queue with changes asked: the agent rewrites one per cycle with the editor's asks
      const held = await prisma.marketingPost.findFirst({ where: { agentId: agent.id, status: 'review', agentMeta: { path: ['editorPending'], equals: true } }, orderBy: { reviewedAt: 'asc' }, select: { id: true, title: true, agentMeta: true } })
      if (held && timeLeft() > 200_000) {
        // Marked first: whatever happens, the agent tries once, never in a loop
        await prisma.marketingPost.update({ where: { id: held.id }, data: { agentMeta: json({ ...((held.agentMeta as object | null) ?? {}), editorPending: false }) } })
        const r = await applyEditorSuggestions(agent, held.id).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : 'error' }))
        report.push(`aplicar pedidos del editor ${held.id}: ${r.ok ? r.summary : r.error}`)
        await notify(noticeTarget(agent), {
          type: 'editorial_review', title: r.ok ? `Nueva versión de «${held.title}» con lo que pidió el editor` : `No se pudo reescribir «${held.title}»`,
          body: r.ok ? `${r.summary}. Revísala y apruébala.` : r.error, url: postUrl(held.id), postId: held.id, dedupeKey: `edapply:${held.id}:${bogota(now).key}`,
        })
      }
    }

    // Pieces waiting for a person because the agents did not agree: Haggo decides, a few per cycle
    {
      const stuck = await prisma.marketingPost.findMany({
        where: { agentId: agent.id, status: 'review', updatedAt: { lt: new Date(now.getTime() - 30 * 60_000) } },
        orderBy: { updatedAt: 'asc' }, take: 20,
        select: { id: true, ideaId: true, reviewStatus: true, agentMeta: true, variants: { select: { channel: true } } },
      })
      let decided = 0
      for (const p of stuck) {
        // A decision is one short model call: it only needs to leave room for the drafting that follows
        if (timeLeft() < 90_000 || decided >= 3) break
        // Already decided once: what Haggo left to a person stays with that person
        const prior = (p.agentMeta as { arbiter?: { reason?: string } } | null)?.arbiter
        if (prior && !isTransientArbitration(prior)) continue
        decided++
        const meta = (p.agentMeta as { instruction?: string | null; risks?: string[]; guardrails?: Array<{ severity: string; message: string }>; review?: { score?: number | null; summary?: string } | null; arbiter?: { decision?: string } | null } | null) ?? {}
        const mode = modeFor(agent, p.variants.map((v) => v.channel as MarketingChannel))
        if (mode === 'copilot') continue
        // The mandatory review did not run (failed, cut, never): it runs now; Haggo never decides without it
        let reviewStatus = p.reviewStatus
        if (editorial.required && reviewApplies(editorial, 'agent') && !['approved', 'overridden', 'changes', 'rejected'].includes(reviewStatus ?? '')) {
          if (timeLeft() < 150_000) break
          const again = await ensureAgentReview(agent, p.id, null, 'agent')
          reviewStatus = again.ok ? 'approved' : again.status ?? 'failed'
          if (reviewStatus === 'failed') { report.push(`revisión ${p.id}: no se pudo hacer, se reintenta`); continue }
        }
        const r = await withRun(agent, 'review', { postId: p.id, trigger: 'arbiter' }, async (meter) => {
          const editorStatus = (['approved', 'changes', 'rejected', 'failed'].includes(reviewStatus ?? '') ? reviewStatus : reviewStatus === 'overridden' ? 'approved' : null) as ArbiterCase['editorStatus']
          const a = await arbitratePiece(agent, p.id, { editorStatus, score: meta.review?.score ?? null, summary: meta.review?.summary ?? '', risks: meta.risks ?? [], issues: meta.guardrails ?? [], requestedByPerson: Boolean(meta.instruction) }, meter)
          const res = await applyArbitration(agent, p.id, p.ideaId, a, mode)
          if (a.transient) return { summary: `Haggo no pudo decidir sobre «${p.id}» y lo reintentará: ${a.reason}`, value: a }
          return { summary: `Haggo decidió ${a.decision === 'publish' ? 'publicar' : a.decision === 'discard' ? 'descartar' : 'dejarla a una persona'} «${p.id}»: ${a.reason}${a.decision === 'publish' && !res.ok ? ` · no se programó: ${res.message}` : ''}`, value: a }
        })
        report.push(`árbitro ${p.id}: ${r.ok ? r.summary : r.error}`)
        if (r.ok && r.value.transient) break
      }
    }

    // Ideas left «proposed» from a time the agent was in copilot: accepted now if their date is ahead
    if (modeFor(agent, enabledChannels(config), { ignoreTrial: true }) !== 'copilot') {
      const adopted = await prisma.marketingIdea.updateMany({ where: { agentId: agent.id, status: 'proposed', targetDate: { gt: now } }, data: { status: 'accepted' } })
      if (adopted.count) report.push(`${adopted.count} idea(s) propuestas aceptadas`)
    }

    let planned = false
    if (timeLeft() > 120_000 && (!agent.lastPlannedAt || now.getTime() - agent.lastPlannedAt.getTime() > PLAN_EVERY_MS)) {
      const r = await planIdeas(agent, now)
      report.push(`plan: ${r.ok ? r.summary : r.error}`)
      planned = r.ok && !r.skipped
    }

    const due = await prisma.marketingIdea.findMany({
      where: { agentId: agent.id, status: 'accepted', targetDate: { lte: new Date(now.getTime() + config.schedule.draftLeadHours * H) } },
      orderBy: [{ targetDate: 'asc' }, { score: 'desc' }],
      take: planned ? 1 : MAX_DRAFTS_PER_CYCLE,
    })
    for (const idea of due) {
      if (timeLeft() < 120_000) break
      const r = await draftIdea(agent, idea.id, { deadline: Date.now() + timeLeft() })
      report.push(`redactar: ${r.ok ? r.summary : r.error}`)
      if (!r.ok) {
        // One idea that keeps failing must not hold back the rest: dropped after 3 failures (or at once if it cannot work)
        const failures = await prisma.marketingAgentRun.count({ where: { agentId: agent.id, type: 'draft', status: 'error', input: { path: ['ideaId'], equals: idea.id } } })
        const hopeless = /no tiene canales activos|no está aceptada|Idea no encontrada/.test(r.error)
        if (hopeless || failures >= 3) {
          await prisma.marketingIdea.update({ where: { id: idea.id }, data: { status: 'discarded', rejectedReason: `No se pudo redactar: ${r.error}`.slice(0, 500) } }).catch(() => null)
          report.push(`idea descartada tras ${failures} intento(s)`)
        }
        // Budget or AI unavailable: the same for every idea, stop here
        if (/Presupuesto|Tope mensual|Límite diario|no está configurada/.test(r.error)) break
        continue
      }
      Object.assign(agent, await loadAgent(agent.id))
    }

    // The style examples shown in the settings: replaced by AI ones once image AI works (one per cycle)
    if (timeLeft() > 110_000 && config.images.source === 'ai') {
      const r = await upgradeOneStyleExample(agent).catch((err: unknown) => `ejemplo de estilo: ${err instanceof Error ? err.message : 'error'}`)
      if (r) report.push(r)
    }

    if (timeLeft() > 100_000) {
      const r = await preflightAgentPieces(agent, timeLeft)
      if (r) report.push(`probar con Meta: ${r}`)
    }

    if (timeLeft() > 90_000 && (!agent.lastLearnedAt || now.getTime() - agent.lastLearnedAt.getTime() > LEARN_EVERY_MS)) {
      const r = await learn(agent, now)
      report.push(`aprender: ${r.ok ? r.summary : r.error}`)
    }
    return { agentId, report }
  } catch (err) {
    logger.error('Agent cycle failed', { agentId, err: err instanceof Error ? err.message : err })
    return { agentId, error: err instanceof Error ? err.message : 'error' }
  } finally {
    await prisma.marketingAgent.update({ where: { id: agentId }, data: { lockedUntil: null, lastRunAt: new Date() } }).catch(() => null)
  }
}

/**
 * Reels and stories the agent wrote are tested with Meta before their time (container / upload without
 * publishing). A rejection takes the piece off the schedule and tells the team why; the publisher
 * would only find it out at publishing time.
 */
async function preflightAgentPieces(agent: Agent, timeLeft: () => number) {
  const since = new Date(Date.now() - 3 * 24 * H)
  const posts = await prisma.marketingPost.findMany({
    where: { agentId: agent.id, createdAt: { gte: since }, status: { in: ['review', 'approved', 'scheduled'] }, variants: { some: { format: { in: ['reel', 'story'] } } } },
    select: { id: true, title: true, status: true, agentMeta: true },
    orderBy: { createdAt: 'asc' },
    take: 50,
  })
  // The untested ones (the tested ones must not use up the places)
  const todo = posts.filter((p) => !(p.agentMeta as { preflight?: unknown } | null)?.preflight).slice(0, 3)
  const done: string[] = []
  for (const p of todo) {
    if (timeLeft() < 100_000) break
    const results = await preflightPost(p.id, { maxWaitMs: 45_000 }).catch((err: unknown) => {
      logger.warn('Agent preflight failed', { postId: p.id, err: err instanceof Error ? err.message : err })
      return null
    })
    if (!results) continue
    const failed = results.filter((r) => r.status === 'failed')
    done.push(`«${p.title}» ${failed.length ? 'rechazada' : 'aceptada'}`)
    if (!failed.length) continue
    // Meta would refuse it at publishing time: off the schedule, to a person
    await cancelScheduled(p.id)
    await prisma.marketingPost.update({ where: { id: p.id }, data: { status: 'draft', approvedAt: null } })
    await notify(noticeTarget(agent), {
      type: 'failed', title: `Meta rechazó «${p.title}» en la prueba previa`,
      body: failed.map((f) => `${f.channel === 'INSTAGRAM' ? 'Instagram' : 'Facebook'} (${f.format}): ${f.detail}`).join(' · ').slice(0, 900),
      url: postUrl(p.id), postId: p.id, dedupeKey: `preflight:${p.id}`,
    })
  }
  return done.join(', ')
}

/** Cron: active agents, least recently run first, within the function's time. */
export async function runMarketingAgents(budgetMs = 250_000) {
  const deadline = Date.now() + budgetMs
  const agents = await prisma.marketingAgent.findMany({ where: { status: 'active' }, orderBy: { lastRunAt: { sort: 'asc', nulls: 'first' } }, select: { id: true }, take: 20 })
  const results = []
  for (const a of agents) {
    if (deadline - Date.now() < 60_000) break
    results.push(await runAgentCycle(a.id, deadline))
  }
  const watchdog = await publishingWatchdog(new Date(), { deadline }).catch((err: unknown) => ({ error: err instanceof Error ? err.message : 'error' }))
  return { agents: agents.length, ran: results.length, results, watchdog }
}

const FILL_FORMAT_LABEL: Record<string, string> = { feed: 'Post', carousel: 'Carrusel', reel: 'Reel', story: 'Historia', foto: 'Foto', texto: 'Texto', enlace: 'Enlace', historia: 'Historia' }
const fillLabel = (channel: MarketingChannel, format: string) => `${FILL_FORMAT_LABEL[format] ?? format} de ${channel === 'INSTAGRAM' ? 'Instagram' : channel === 'FACEBOOK' ? 'Facebook' : 'el blog'}`
/** Pieces the watchdog writes right away per run (the rest are drafted by the next cycles, nearest day first). */
const FILL_DRAFTS_PER_RUN = 2

/** Services whose pieces brought conversations, requests or bookings, best first, with their best piece. */
async function workedServices(agentId: string, now: Date) {
  const rows = await learningRows({ agentId }, now, 60)
  const by = new Map<string, { service: string; title: string; conversations: number; requests: number; score: number; best: number }>()
  for (const r of rows) {
    const service = r.features.service
    if (!service) continue
    const score = outcomeOf(r.metrics)
    const g = by.get(service) ?? { service, title: r.title, conversations: 0, requests: 0, score: 0, best: -1 }
    g.conversations += r.metrics.conversations
    g.requests += r.metrics.requests ?? 0
    g.score += score
    if (score > g.best) { g.best = score; g.title = r.title }
    by.set(service, g)
  }
  return Array.from(by.values()).filter((g) => g.score > 0).sort((a, b) => b.score - a.score)
}

/**
 * The watchdog's repair: the required daily pieces (minDaily) missing today and in the next
 * `watchdog.lookaheadDays` become ideas at once (no model call: what worked, in the missing format), and
 * the nearest ones are written right away through the normal path (editorial review, guardrails, slots,
 * quiet hours, daily cap and budget all apply). Recorded as a run of the agent and a notice.
 */
export async function autoFillAgent(agentId: string, now = new Date(), deadline = Date.now() + 60_000) {
  return withAgentLock(agentId, async () => {
    const agent = await loadAgent(agentId)
    if (!agent || agent.status !== 'active') return null
    const config = configOf(agent)
    if (!config.watchdog.autoFill) return null
    const strategy = strategyOf(agent)
    if (!agent.strategyApprovedAt || !strategy) return { created: 0, drafted: [] as string[], missing: [] as string[], note: 'falta aprobar la estrategia' }
    const days = watchdogDays(now, config.watchdog.lookaheadDays)
    const endsAt = config.alwaysOn ? null : agent.campaign.endsAt
    const usable = days.filter((d) => !endsAt || Date.parse(`${d}T00:00:00-05:00`) <= endsAt.getTime())
    if (!usable.length) return null
    // From the start of today (Bogotá): what already went out today counts
    const dayStart = new Date(`${bogota(now).key}T00:00:00-05:00`)
    const planned = await plannedPieces(agent.id, dayStart, config.watchdog.lookaheadDays + 2)
    const missing = dailyShortfall({ days: usable, channels: config.channels, planned, allowedDays: config.schedule.days })
    if (!missing.length) return { created: 0, drafted: [] as string[], missing: [] as string[] }
    const missingText = missing.map((m) => `${m.day} ${fillLabel(m.channel, m.format).toLowerCase()} (${m.have}/${m.need})`)
    // Ideas that keep failing are dropped and would come back every run: at most twice the days' quota per day
    const perDay = AGENT_CHANNELS.reduce((a, c) => a + (config.channels[c].enabled ? Object.values(config.channels[c].minDaily ?? {}).reduce((x, n) => x + n, 0) : 0), 0)
    const cap = 2 * perDay * (config.watchdog.lookaheadDays + 1)
    const madeToday = await prisma.marketingIdea.count({ where: { agentId: agent.id, createdAt: { gte: dayStart }, rationale: { startsWith: WATCHDOG_RATIONALE } } })
    if (madeToday >= cap) return { created: 0, drafted: [] as string[], missing: missingText, note: `ya creó ${madeToday} piezas hoy (tope ${cap}): revisa por qué no salen` }

    const r = await withRun(agent, 'plan', { watchdog: true, missing }, async () => {
      const [catalog, recent, worked, pastIdeas] = await Promise.all([
        catalogFor(config),
        recentTopics(agent.id, now, 7),
        workedServices(agent.id, now),
        prisma.marketingIdea.findMany({ where: { agentId: agent.id, createdAt: { gte: new Date(now.getTime() - 30 * DAY) }, status: { not: 'rejected' } }, select: { pillar: true } }),
      ])
      const ideas = fillIdeas({
        missing, pillars: pillarDeficit(strategy.pillars, pastIdeas).map((o) => o.pillar), services: catalog.services.map((x) => x.name),
        worked, recentServices: recent.map((x) => x.service).filter((x): x is string => Boolean(x)), formatLabel: fillLabel,
      })
      const created: Array<{ id: string; status: string; targetDate: Date }> = []
      for (const idea of ideas.slice(0, cap - madeToday)) {
        const t = nextAgentState('new', 'idea_created', modeFor(agent, idea.channels, { ignoreTrial: true }))!
        const row = await prisma.marketingIdea.create({
          data: {
            agentId: agent.id, pillar: idea.pillar, service: idea.service, angle: idea.angle, hypothesis: idea.hypothesis, channels: idea.channels, formats: json(idea.formats),
            targetDate: new Date(`${idea.targetDate}T12:00:00-05:00`), slotHint: null, rationale: idea.rationale, explore: false, score: 0.9,
            status: t.state === 'idea_proposed' ? 'proposed' : 'accepted',
          },
          select: { id: true, status: true, targetDate: true },
        })
        created.push(row)
      }
      const proposed = created.filter((c) => c.status === 'proposed').length
      return { summary: `Vigilante: ${created.length} pieza(s) que faltaban (${missingText.join('; ')})${proposed ? `; ${proposed} esperan tu aprobación (copiloto)` : ''}`.slice(0, 1000), value: created, output: { missing, ideas: created.map((c) => c.id) } }
    })
    if (!r.ok) return { created: 0, drafted: [] as string[], missing: missingText, note: r.error }
    await notify(noticeTarget(agent), {
      type: 'ideas', title: `Faltaban publicaciones obligatorias: el agente las está preparando (${agent.campaign.name})`,
      body: `${missingText.join(' · ')}. Pasan por la revisión editorial y los límites del agente como cualquier pieza.`.slice(0, 900),
      url: agentUrl(agent.id), dedupeKey: `watchdog:${agent.id}:${bogota(now).key}:${missing.map((m) => `${m.day}${m.channel}${m.format}`).join(',').slice(0, 120)}`,
    })
    // The nearest ones are written now, within the time and budget left
    const drafted: string[] = []
    for (const idea of r.value.filter((c) => c.status === 'accepted').sort((a, b) => a.targetDate.getTime() - b.targetDate.getTime())) {
      if (drafted.length >= FILL_DRAFTS_PER_RUN || deadline - Date.now() < 150_000) break
      if (await spendBlock(agent)) break
      const d = await draftIdea(agent, idea.id, { deadline })
      drafted.push(d.ok ? d.summary : `no se pudo redactar: ${d.error}`)
      if (!d.ok) break
      Object.assign(agent, await loadAgent(agent.id))
    }
    return { created: r.value.length, drafted, missing: missingText }
  })
}

/**
 * Publishing must never stop silently. Every run checks the agents that must publish (always-on, or with
 * required daily formats): stopped → critical incident (WhatsApp to the admins); active but missing a
 * required daily piece today or in the next days → the agent creates it at once (autoFill), and only
 * what it could not fix opens an incident; publications failing in the last 24 h → incident. One open
 * incident per kind and agent, resolved by itself as soon as its condition clears.
 */
export async function publishingWatchdog(now = new Date(), opts: { deadline?: number } = {}) {
  const deadline = opts.deadline ?? Date.now() + 60_000
  const agents = await prisma.marketingAgent.findMany({ select: { id: true, status: true, config: true, campaign: { select: { name: true } } } })
  const { openIncident } = await import('@/lib/ops/platform-ops')
  const raise = async (type: string, title: string, description: string, severity: 'CRITICAL' | 'HIGH') => {
    const open = await prisma.adminIncident.findFirst({ where: { type, status: { in: ['OPEN', 'ACKNOWLEDGED'] } }, select: { id: true } })
    if (open) {
      await prisma.adminIncident.update({ where: { id: open.id }, data: { occurrences: { increment: 1 }, lastSeenAt: now, description } })
      return false
    }
    await openIncident({ type, title, description, severity, source: 'marketing-watchdog', route: '/admin/marketing' })
    return true
  }
  // A notice must not stay stuck: what cleared is resolved at once (types by prefix; `keep` stays open)
  const clear = (prefix: string, keep?: string) => prisma.adminIncident.updateMany({
    where: { type: { startsWith: prefix, ...(keep ? { not: keep } : {}) }, source: 'marketing-watchdog', status: { in: ['OPEN', 'ACKNOWLEDGED'] } },
    data: { status: 'RESOLVED', resolvedBy: 'sistema', resolvedAt: now },
  })
  const out: string[] = []
  for (const a of agents) {
    const config = readAgentConfig(a.config)
    const hasDaily = AGENT_CHANNELS.some((c) => config.channels[c].enabled && Object.values(config.channels[c].minDaily ?? {}).some((n) => n > 0))
    if (!config.alwaysOn && !hasDaily) continue
    const name = a.campaign.name
    if (a.status !== 'active') {
      if (config.alwaysOn && await raise(`marketing:stopped:${a.id}`, `El agente de marketing «${name}» está detenido`, `Está en estado «${a.status}» y debe publicar siempre. Actívalo en Publicaciones → Agente.`, 'CRITICAL')) out.push(`detenido: ${name}`)
      continue
    }
    await clear(`marketing:stopped:${a.id}`)

    if (config.watchdog.autoFill && hasDaily && deadline - Date.now() > 20_000) {
      const r = await autoFillAgent(a.id, now, deadline).catch((err: unknown) => ({ created: 0, drafted: [] as string[], missing: [] as string[], note: err instanceof Error ? err.message : 'error' }))
      if (r && (r.created || r.drafted.length || ('note' in r && r.note))) out.push(`rellenó «${name}»: ${r.created} idea(s), ${r.drafted.length} redactada(s)${'note' in r && r.note ? ` · ${r.note}` : ''}`)
    }

    // Required daily formats for today (published or queued) and, from noon on, for tomorrow
    const today = bogota(now).key
    const days = [today, ...(bogota(now).hour >= 12 ? [addDays(today, 1)] : [])]
    const pubs = await prisma.marketingPublication.findMany({
      where: { post: { agentId: a.id }, status: { in: ['scheduled', 'publishing', 'processing', 'published'] }, scheduledAt: { gte: new Date(now.getTime() - DAY), lte: new Date(now.getTime() + 2 * DAY) } },
      select: { channel: true, scheduledAt: true, variantId: true },
    })
    const formats = new Map((await prisma.marketingPostVariant.findMany({ where: { id: { in: pubs.map((p) => p.variantId) } }, select: { id: true, format: true } })).map((v) => [v.id, v.format]))
    const missing: string[] = []
    for (const channel of AGENT_CHANNELS) {
      const plan = config.channels[channel]
      if (!plan.enabled) continue
      for (const [format, n] of Object.entries(plan.minDaily ?? {})) {
        for (const day of days) {
          if (!config.schedule.days.includes(new Date(`${day}T12:00:00Z`).getUTCDay())) continue
          // Facebook «historia» goes out as a «story»: the same requirement
          const have = pubs.filter((p) => p.channel === channel && bogota(p.scheduledAt).key === day && isDailyFormat(channel, formats.get(p.variantId) ?? null, format)).length
          if (have < n) missing.push(`${day} ${channel === 'INSTAGRAM' ? 'Instagram' : channel === 'FACEBOOK' ? 'Facebook' : 'blog'} ${format} (${have}/${n})`)
        }
      }
    }
    const gapType = `marketing:gap:${a.id}:${days[0]}`
    if (missing.length) {
      if (config.alwaysOn && await raise(gapType, `Faltan publicaciones obligatorias de «${name}»`, `Sin programar: ${missing.join('; ')}. ${config.watchdog.autoFill ? 'El vigilante ya creó las piezas que faltaban y las está redactando' : 'El agente las está preparando'}; si no aparecen en unas horas, revisa ideas y borradores en Publicaciones → Agente.`, 'HIGH')) out.push(`faltan: ${missing.length}`)
      // Days already gone are not a gap anymore
      await clear(`marketing:gap:${a.id}:`, gapType)
    } else await clear(`marketing:gap:${a.id}:`)
    const failed = await prisma.marketingPublication.count({ where: { post: { agentId: a.id }, status: 'failed', updatedAt: { gte: new Date(now.getTime() - DAY) } } })
    if (failed) {
      if (await raise(`marketing:failed:${a.id}:${today}`, `${failed} ${failed === 1 ? 'publicación falló' : 'publicaciones fallaron'} en «${name}»`, 'Revisa el error en Publicaciones (Meta, token o formato) y reintenta.', 'HIGH')) out.push(`fallidas: ${failed}`)
      await clear(`marketing:failed:${a.id}:`, `marketing:failed:${a.id}:${today}`)
    } else await clear(`marketing:failed:${a.id}:`)
  }
  return out
}
