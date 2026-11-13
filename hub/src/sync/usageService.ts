import type { UsageSummaryBucket, UsageSummaryResponse } from '@hapi/protocol/apiTypes'
import type { StoredMessage, StoredSession } from '../store'
import type { UsageEvent } from '../store/usage'
import type { Store } from '../store'

type RecordValue = Record<string, unknown>

/**
 * The source keys of the two Claude usage sources.
 *
 * The frames are the assistant messages; the turns are the result frames
 * that close a turn and report its usage as a whole.
 */
const CLAUDE_FRAME_SOURCE_PREFIX = 'claude|'
const CLAUDE_TURN_SOURCE_PREFIX = 'claude-turn|'

function asRecord(value: unknown): RecordValue | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as RecordValue
        : null
}

function asCount(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : null
}

function firstCount(record: RecordValue, ...keys: string[]): number {
    for (const key of keys) {
        const value = asCount(record[key])
        if (value !== null) return value
    }
    return 0
}

function normalizeInputTokens(
    data: RecordValue,
    inputTokens: number,
    cacheReadTokens: number,
    cacheCreationTokens: number,
    legacySemantics: 'includes-cache' | 'excludes-cache'
): number {
    // v1 generic usage messages make their input contract self-describing.
    // Unknown/missing metadata intentionally falls back to the historical
    // provider shape so already persisted transcripts remain readable.
    const declaredSemantics = data.usageSchema === 'hapi.usage.v1'
        && (data.inputTokenSemantics === 'includes-cache' || data.inputTokenSemantics === 'excludes-cache')
        ? data.inputTokenSemantics
        : null
    const semantics = declaredSemantics ?? legacySemantics
    return semantics === 'excludes-cache'
        ? inputTokens + cacheReadTokens + cacheCreationTokens
        : inputTokens
}

function sessionAgent(session: StoredSession): string {
    const metadata = asRecord(session.metadata)
    const flavor = metadata?.flavor
    return typeof flavor === 'string' && flavor.trim() ? flavor.trim() : 'unknown'
}

function sessionModel(session: StoredSession): string | null {
    return typeof session.model === 'string' && session.model.trim() ? session.model.trim() : null
}

/**
 * The model a Claude turn was measured on.
 *
 * The result frame reports its usage per model, and the key is the model the
 * agent actually ran on — which the session's own model does not have to be
 * (the session may have switched models mid-life). A turn can involve more
 * than one model (the main model plus a small one for a subagent), so the
 * one that produced the most output is the turn's own model.
 */
function claudeTurnModel(summary: RecordValue): string | null {
    const modelUsage = asRecord(summary.modelUsage)
    if (!modelUsage) return null
    let bestModel: string | null = null
    let bestOutput = -1
    for (const [model, rawUsage] of Object.entries(modelUsage)) {
        const name = model.trim()
        if (!name) continue
        const output = asCount(asRecord(rawUsage)?.outputTokens) ?? 0
        if (output > bestOutput) {
            bestOutput = output
            bestModel = name
        }
    }
    return bestModel
}

function parseUsageEvent(session: StoredSession, message: StoredMessage): UsageEvent | null {
    const envelope = asRecord(message.content)
    if (envelope?.role !== 'agent') return null

    const payload = asRecord(envelope.content)
    if (!payload) return null
    const data = asRecord(payload.data)
    if (!data) return null

    // Claude's result frame. It closes a turn and reports that turn's usage:
    // the increment of every request the turn made. The remote (SDK) path
    // reports an all-zero usage block on the assistant frames and only here
    // the real numbers, so this is where the tokens of a remote turn come
    // from. The local (transcript) path has no result frame at all and keeps
    // reporting on its assistant frames.
    if (payload.type === 'output' && data.type === 'system' && data.subtype === 'turn_duration') {
        const summary = asRecord(data.resultSummary)
        if (!summary) return null
        const usage = asRecord(summary.usage)
        if (!usage) return null
        const inputTokens = firstCount(usage, 'input_tokens', 'inputTokens')
        const outputTokens = firstCount(usage, 'output_tokens', 'outputTokens')
        const cacheReadTokens = firstCount(usage, 'cache_read_input_tokens', 'cacheReadTokens', 'cachedInputTokens')
        const cacheCreationTokens = firstCount(usage, 'cache_creation_input_tokens', 'cacheCreationTokens', 'cacheWriteInputTokens')
        const measured = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens > 0
        if (!measured) return null
        const model = claudeTurnModel(summary) ?? sessionModel(session)
        // The result frame carries a fresh uuid per turn, which keeps the
        // upsert key stable and unique across turns.
        const turnId = typeof data.uuid === 'string' && data.uuid ? data.uuid : message.id
        return {
            sessionId: session.id,
            sourceKey: `${CLAUDE_TURN_SOURCE_PREFIX}${turnId}`,
            sourceSeq: message.seq,
            createdAt: message.createdAt,
            agent: 'claude',
            model,
            kind: 'delta',
            inputTokens: normalizeInputTokens(data, inputTokens, cacheReadTokens, cacheCreationTokens, 'excludes-cache'),
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            lastInputTokens: null,
            lastOutputTokens: null,
            lastCacheReadTokens: null,
            lastCacheCreationTokens: null
        }
    }

    // Claude stream-json/SDK messages. A stream emits several updates for one
    // assistant message, so the provider's message id is the stable upsert key.
    if (payload.type === 'output' && data.type === 'assistant') {
        const assistant = asRecord(data.message)
        const usage = asRecord(assistant?.usage)
        if (!usage) return null
        const inputTokens = firstCount(usage, 'input_tokens', 'inputTokens')
        const outputTokens = firstCount(usage, 'output_tokens', 'outputTokens')
        const cacheReadTokens = firstCount(usage, 'cache_read_input_tokens', 'cacheReadTokens', 'cachedInputTokens')
        const cacheCreationTokens = firstCount(usage, 'cache_creation_input_tokens', 'cacheCreationTokens', 'cacheWriteInputTokens')
        const providerId = typeof assistant?.id === 'string' ? assistant.id : message.id
        const model = typeof assistant?.model === 'string' && assistant.model.trim()
            ? assistant.model.trim()
            : null
        // A provider that answers with an all-zero usage block still made a
        // request. Dropping the sample made the agent vanish from the
        // dashboard entirely; keeping it records the request and credits no
        // tokens, which is what the zero usage actually says.
        const measured = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens > 0
        return {
            sessionId: session.id,
            sourceKey: `${CLAUDE_FRAME_SOURCE_PREFIX}${providerId}`,
            sourceSeq: message.seq,
            createdAt: message.createdAt,
            agent: 'claude',
            model,
            kind: 'delta',
            inputTokens: measured
                ? normalizeInputTokens(data, inputTokens, cacheReadTokens, cacheCreationTokens, 'excludes-cache')
                : 0,
            outputTokens: measured ? outputTokens : 0,
            cacheReadTokens: measured ? cacheReadTokens : 0,
            cacheCreationTokens: measured ? cacheCreationTokens : 0,
            lastInputTokens: null,
            lastOutputTokens: null,
            lastCacheReadTokens: null,
            lastCacheCreationTokens: null
        }
    }

    // Codex forwards cumulative thread totals plus the most recent request.
    // ACP-compatible backends wrap per-request usage in `total`, so only Codex
    // should be diffed as a cumulative stream.
    if (data.type === 'token_count' || data.type === 'usage') {
        if (data.hapiUsageScope === 'imported-history') return null
        const info = asRecord(data.info) ?? data
        const agent = sessionAgent(session)
        const explicitThreadId = typeof data.threadId === 'string'
            ? data.threadId
            : typeof data.thread_id === 'string'
                ? data.thread_id
                : null
        const metadata = asRecord(session.metadata)
        const hasImportedCodexHistory = typeof metadata?.codexSourceSessionId === 'string'
            || metadata?.lifecycleState === 'imported'
        if (agent === 'codex' && explicitThreadId === null && hasImportedCodexHistory) {
            return null
        }
        const cumulativeTotal = agent === 'codex'
            ? asRecord(info.total)
                ?? asRecord(info.total_token_usage)
                ?? asRecord(info.totalTokenUsage)
            : null
        const last = asRecord(info.last)
            ?? asRecord(info.last_token_usage)
            ?? asRecord(info.lastTokenUsage)
            ?? (data.type === 'usage' ? info : null)
        const total = cumulativeTotal ?? (agent === 'codex' ? last : asRecord(info.total) ?? info)
        if (!total) return null
        const rawInputTokens = firstCount(total, 'inputTokens', 'input_tokens')
        const outputTokens = firstCount(total, 'outputTokens', 'output_tokens')
        const cacheReadTokens = firstCount(total, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cache_read_input_tokens')
        const cacheCreationTokens = firstCount(total, 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationTokens', 'cache_creation_input_tokens')
        if (rawInputTokens + outputTokens + cacheReadTokens + cacheCreationTokens <= 0) return null
        const threadId = explicitThreadId ?? session.id
        const scope = typeof data.scopeRole === 'string'
            ? data.scopeRole
            : typeof data.scope_role === 'string'
                ? data.scope_role
                : 'parent'
        const isCumulative = cumulativeTotal !== null
        const turnId = typeof data.turnId === 'string'
            ? data.turnId
            : typeof data.turn_id === 'string'
                ? data.turn_id
                : ''
        const model = typeof data.model === 'string' && data.model.trim()
            ? data.model.trim()
            : null
        // Codex/Kimi provider formats have always reported inclusive input.
        // Imported Pi usage is known-inclusive, and for generic ACP an own
        // `model` property is the only strong provenance for the unmarked
        // inclusive wire introduced with the usage dashboard. Older ambiguous
        // payloads are conservatively treated as cache-exclusive.
        const legacyInputSemantics = agent === 'codex'
            || agent === 'kimi'
            || (agent === 'pi' && message.localId?.startsWith('pi:'))
            || Object.prototype.hasOwnProperty.call(data, 'model')
            ? 'includes-cache'
            : 'excludes-cache'
        const inputTokens = normalizeInputTokens(
            data,
            rawInputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            legacyInputSemantics
        )
        const lastOutputTokens = last ? firstCount(last, 'outputTokens', 'output_tokens') : null
        const lastCacheReadTokens = last
            ? firstCount(last, 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cache_read_input_tokens')
            : null
        const lastCacheCreationTokens = last
            ? firstCount(last, 'cacheWriteInputTokens', 'cache_write_input_tokens', 'cacheCreationTokens', 'cache_creation_input_tokens')
            : null
        const lastInputTokens = last
            ? normalizeInputTokens(
                data,
                firstCount(last, 'inputTokens', 'input_tokens'),
                lastCacheReadTokens ?? 0,
                lastCacheCreationTokens ?? 0,
                legacyInputSemantics
            )
            : null
        return {
            sessionId: session.id,
            sourceKey: isCumulative
                ? [
                    'cumulative',
                    threadId,
                    scope,
                    turnId,
                    inputTokens,
                    outputTokens,
                    cacheReadTokens,
                    cacheCreationTokens
                ].join('|')
                : `delta|${message.id}`,
            sourceSeq: message.seq,
            createdAt: message.createdAt,
            agent,
            model,
            kind: isCumulative ? 'cumulative' : 'delta',
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            lastInputTokens,
            lastOutputTokens,
            lastCacheReadTokens,
            lastCacheCreationTokens
        }
    }

    // Antigravity (agy) emits per-turn round-summary payloads rather than token_count.
    if (data.type === 'round-summary') {
        const summary = asRecord(data.summary)
        if (summary?.provider === 'agy') {
            const agyUsage = asRecord(summary.agy_usage)
            if (!agyUsage) return null
            const inputTokens = firstCount(agyUsage, 'input_tokens', 'inputTokens')
            const outputTokens = firstCount(agyUsage, 'output_tokens', 'outputTokens')
            const cacheReadTokens = firstCount(agyUsage, 'cache_read_tokens', 'cacheReadTokens')
            if (inputTokens + outputTokens + cacheReadTokens <= 0) return null
            const model = typeof summary.model === 'string' && summary.model.trim()
                ? summary.model.trim()
                : null
            return {
                sessionId: session.id,
                sourceKey: `delta|${message.id}`,
                sourceSeq: message.seq,
                createdAt: message.createdAt,
                agent: 'agy',
                model,
                kind: 'delta',
                inputTokens: inputTokens + cacheReadTokens,
                outputTokens,
                cacheReadTokens,
                cacheCreationTokens: 0,
                lastInputTokens: null,
                lastOutputTokens: null,
                lastCacheReadTokens: null,
                lastCacheCreationTokens: null
            }
        }
    }

    return null
}

function collectUsageEvents(store: Store, sessions: StoredSession[]): void {
    const scanStates = store.usage.getScanStates(sessions.map((session) => session.id))
    for (const session of sessions) {
        const messageEpoch = store.messages.getMessageEpoch(session.id)
        const scanState = scanStates.get(session.id)
        const replaceEvents = !scanState || scanState.messageEpoch !== messageEpoch
        const afterSeq = replaceEvents ? 0 : scanState.lastSeq
        const messages = store.messages.getMessagesAfterSeq(session.id, afterSeq)
        const events = new Map<string, UsageEvent>()
        let indexedModels: Map<string, string> | null = null
        const getIndexedModel = (sourceKey: string): string | null => {
            if (indexedModels === null) {
                indexedModels = new Map(
                    store.usage.getEvents([session.id])
                        .filter((event): event is UsageEvent & { model: string } => event.model !== null)
                        .map((event) => [event.sourceKey, event.model])
                )
            }
            return indexedModels.get(sourceKey) ?? null
        }
        const fallbackModel = sessionModel(session)
        for (const message of messages) {
            const event = parseUsageEvent(session, message)
            if (!event) continue
            const existingEvent = events.get(event.sourceKey)
            const explicitModel = event.model
            event.model = explicitModel
                ?? existingEvent?.model
                ?? getIndexedModel(event.sourceKey)
                ?? fallbackModel
            if (event.kind === 'delta' || !existingEvent) {
                events.set(event.sourceKey, event)
            } else if (explicitModel !== null) {
                // A replay may add model metadata missing from the original snapshot.
                existingEvent.model = explicitModel
            }
        }
        const lastSeq = messages.at(-1)?.seq ?? afterSeq
        if (messages.length > 0 || replaceEvents) {
            store.usage.recordScan(
                session.id,
                messageEpoch,
                lastSeq,
                Array.from(events.values()),
                replaceEvents
            )
        }
    }
}

type Totals = Omit<UsageSummaryBucket, 'key'>

function emptyTotals(): Totals {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        totalTokens: 0,
        uncachedTokens: 0,
        requests: 0
    }
}

function addTotals(target: Totals, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheCreationTokens: number): void {
    target.inputTokens += inputTokens
    target.outputTokens += outputTokens
    target.cacheReadTokens += cacheReadTokens
    target.cacheCreationTokens += cacheCreationTokens
    // Codex/Kimi inputTokens already includes cached input. Claude's raw
    // input_tokens excludes cache fields and is normalized before this call.
    target.totalTokens += inputTokens + outputTokens
    target.uncachedTokens += Math.max(0, inputTokens - cacheReadTokens) + outputTokens
    target.requests += 1
}

/**
 * Credit one usage event into every dashboard bucket it belongs to.
 *
 * The token arguments may all be zero: a provider that reports an all-zero
 * usage block still made a request, so the request is counted and the agent
 * stays visible even though no tokens are credited.
 */
function creditUsage(
    totals: Totals,
    daily: Map<string, Totals>,
    byAgent: Map<string, Totals>,
    byModel: Map<string, Totals>,
    event: UsageEvent,
    dayFormatter: Intl.DateTimeFormat,
    sessionsWithUsage: Set<string>,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens: number,
    cacheCreationTokens: number
): void {
    addTotals(totals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
    const eventDayKey = dayKey(event.createdAt, dayFormatter)
    const dailyTotals = daily.get(eventDayKey) ?? emptyTotals()
    addTotals(dailyTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
    daily.set(eventDayKey, dailyTotals)
    const agentTotals = byAgent.get(event.agent) ?? emptyTotals()
    addTotals(agentTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
    byAgent.set(event.agent, agentTotals)
    const modelKey = event.model ?? 'unknown'
    const modelTotals = byModel.get(modelKey) ?? emptyTotals()
    addTotals(modelTotals, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens)
    byModel.set(modelKey, modelTotals)
    sessionsWithUsage.add(event.sessionId)
}

type UsageSnapshot = [number, number, number, number]

function cumulativeSnapshotDelta(
    current: UsageSnapshot,
    previous: UsageSnapshot | null,
    last: UsageSnapshot | null
): UsageSnapshot {
    // A provider reset applies to the entire snapshot. Mixing a `last` value
    // for one regressed counter with deltas from the old baseline for the other
    // counters invents a request that never existed.
    const reset = previous === null || current.some((value, index) => value < previous[index])
    if (reset) return last ?? current
    return current.map((value, index) => value - previous[index]) as UsageSnapshot
}

function toBucket(key: string, totals: Totals): UsageSummaryBucket {
    return { key, ...totals }
}

function createDayFormatter(timeZone: string): Intl.DateTimeFormat {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone,
        calendar: 'iso8601',
        numberingSystem: 'latn',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    })
}

function dayKey(timestamp: number, formatter: Intl.DateTimeFormat): string {
    const parts = formatter.formatToParts(new Date(timestamp))
    const year = parts.find((part) => part.type === 'year')?.value
    const month = parts.find((part) => part.type === 'month')?.value
    const day = parts.find((part) => part.type === 'day')?.value
    if (!year || !month || !day) throw new Error('Failed to format usage day')
    return `${year}-${month}-${day}`
}

export function getUsageSummary(
    store: Store,
    namespace: string,
    range: string | undefined,
    timeZone: string = 'UTC'
): UsageSummaryResponse {
    const sessions = store.sessions.getSessionsByNamespace(namespace)
    // This is intentionally lazy. Existing HAPI databases have no usage table;
    // the first dashboard request backfills history, while later requests only
    // update the idempotent event rows.
    collectUsageEvents(store, sessions)

    const now = Date.now()
    const days = range === '30d' ? 30 : range === 'all' ? null : 7
    const from = days === null ? null : now - days * 24 * 60 * 60 * 1000
    const sessionIds = new Set(sessions.map((session) => session.id))
    const events = store.usage.getEvents(Array.from(sessionIds))
    const isInRange = (event: UsageEvent) => (from === null || event.createdAt >= from) && event.createdAt <= now

    const totals = emptyTotals()
    const daily = new Map<string, Totals>()
    const byAgent = new Map<string, Totals>()
    const byModel = new Map<string, Totals>()
    const sessionsWithUsage = new Set<string>()
    const cumulativePrevious = new Map<string, UsageSnapshot>()
    const cumulativeFingerprints = new Set<string>()
    const dayFormatter = createDayFormatter(timeZone)

    // A Claude turn's result frame reports the turn as a whole, so the
    // assistant frames of that turn would count the same requests a second
    // time. The exclusion happens here rather than while indexing, because
    // the frames of a turn can arrive in different batches: an assistant
    // frame indexed today is superseded by a result frame that only arrives
    // tomorrow. Deciding on the whole set of events makes the outcome the
    // same whether the events were scanned in one batch or many.
    const turnSeqsBySession = new Map<string, number[]>()
    for (const event of events) {
        if (!event.sourceKey.startsWith(CLAUDE_TURN_SOURCE_PREFIX)) continue
        const seqs = turnSeqsBySession.get(event.sessionId) ?? []
        seqs.push(event.sourceSeq)
        turnSeqsBySession.set(event.sessionId, seqs)
    }
    const isSupersededByTurn = (event: UsageEvent): boolean => {
        if (!event.sourceKey.startsWith(CLAUDE_FRAME_SOURCE_PREFIX)) return false
        const turnSeqs = turnSeqsBySession.get(event.sessionId)
        if (!turnSeqs) return false
        return turnSeqs.some((seq) => seq > event.sourceSeq)
    }

    for (const event of events) {
        if (isSupersededByTurn(event)) continue
        let inputTokens = event.inputTokens
        let outputTokens = event.outputTokens
        let cacheReadTokens = event.cacheReadTokens
        let cacheCreationTokens = event.cacheCreationTokens
        let duplicateCumulativeEvent = false
        if (event.kind === 'cumulative') {
            const sourceParts = event.sourceKey.split('|')
            const streamKey = sourceParts.slice(0, 3).join('|')
            const previous = cumulativePrevious.get(streamKey) ?? null
            const current: UsageSnapshot = [
                event.inputTokens,
                event.outputTokens,
                event.cacheReadTokens,
                event.cacheCreationTokens
            ]
            const last: UsageSnapshot | null = event.lastInputTokens !== null
                && event.lastOutputTokens !== null
                && event.lastCacheReadTokens !== null
                && event.lastCacheCreationTokens !== null
                ? [
                    event.lastInputTokens,
                    event.lastOutputTokens,
                    event.lastCacheReadTokens,
                    event.lastCacheCreationTokens
                ]
                : null
            const delta = cumulativeSnapshotDelta(current, previous, last)
            inputTokens = delta[0]
            outputTokens = delta[1]
            cacheReadTokens = delta[2]
            cacheCreationTokens = delta[3]
            cumulativePrevious.set(streamKey, current)
            const turnId = sourceParts[3]
            if (turnId) {
                const fingerprint = [
                    event.sessionId,
                    turnId,
                    event.inputTokens,
                    event.outputTokens,
                    event.cacheReadTokens,
                    event.cacheCreationTokens,
                    event.lastInputTokens,
                    event.lastOutputTokens,
                    event.lastCacheReadTokens,
                    event.lastCacheCreationTokens
                ].join('|')
                duplicateCumulativeEvent = cumulativeFingerprints.has(fingerprint)
                cumulativeFingerprints.add(fingerprint)
            }
        }
        if (duplicateCumulativeEvent || !isInRange(event)) continue
        // A provider that reports an all-zero usage block still made a
        // request. The sample is kept so the agent shows up in the dashboard
        // and the request is counted, but no tokens are credited — none were
        // reported. The token totals stay at zero for it.
        const measuredTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens
        if (measuredTokens <= 0) {
            creditUsage(totals, daily, byAgent, byModel, event, dayFormatter, sessionsWithUsage, 0, 0, 0, 0)
            continue
        }
        // Cache reads and writes partition processed input. Preserve the
        // request and its primary token counts when a provider emits an
        // impossible partition, but conservatively decline to credit either
        // cache bucket because their split is not trustworthy.
        if (cacheReadTokens + cacheCreationTokens > inputTokens) {
            cacheReadTokens = 0
            cacheCreationTokens = 0
        }
        creditUsage(
            totals, daily, byAgent, byModel, event, dayFormatter, sessionsWithUsage,
            inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens
        )
    }

    const sortBuckets = (values: Map<string, Totals>): UsageSummaryBucket[] => Array.from(values.entries())
        .map(([key, value]) => toBucket(key, value))
        .sort((a, b) => b.totalTokens - a.totalTokens)

    return {
        range: { from, to: now },
        totals: { ...totals, sessions: sessionsWithUsage.size },
        daily: Array.from(daily.entries())
            .map(([key, value]) => toBucket(key, value))
            .sort((a, b) => a.key.localeCompare(b.key)),
        byAgent: sortBuckets(byAgent),
        byModel: sortBuckets(byModel),
        updatedAt: now
    }
}
