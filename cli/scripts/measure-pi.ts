/**
 * Pi connection measurement harness.
 *
 * Drives a real `pi --mode rpc` process and measures the paths that the HAPI
 * CLI wrapper pays for on every Pi turn. Used to size the optimization work
 * described in cli/src/pi/README.md.
 *
 * Usage:
 *   bun run scripts/measure-pi.ts turn     # event volume + schema parse cost
 *   bun run scripts/measure-pi.ts payload  # CLI -> hub payload volume
 *   bun run scripts/measure-pi.ts tools    # unthrottled tool-call volume
 *   bun run scripts/measure-pi.ts path     # per-event micro-benchmark (no LLM)
 *   bun run scripts/measure-pi.ts stall    # does the sync log write stall the stream?
 *
 * `turn`, `payload`, `tools` and `stall` use the local Pi install and make one
 * small model call. `path` is offline.
 */

import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convertAgentMessage } from '../src/agent/messageConverter'
import { PiMessageAccumulator } from '../src/pi/piMessageAccumulator'
import { convertPiEvent } from '../src/pi/piEventConverter'
import { PiAgentEventSchema, PiAssistantMessageEventSchema } from '../src/pi/schemas'
import { logger } from '../src/ui/logger'

const MODE = process.argv[2] ?? 'turn'

// ─────────────────────────────────────────────────────────────────────────────
// Offline: the per-event cost of the wrapper's hot path
// ─────────────────────────────────────────────────────────────────────────────

function benchPath(): void {
    const DELTAS = 10_000
    const rawLines: string[] = []
    for (let i = 0; i < DELTAS; i++) {
        rawLines.push(JSON.stringify({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: 'x'.repeat(24), contentIndex: 0 },
            seq: i,
        }))
    }

    const time = (label: string, fn: (i: number) => void) => {
        for (let i = 0; i < 200; i++) fn(i)
        const start = process.hrtime.bigint()
        for (let i = 0; i < DELTAS; i++) fn(i)
        const totalUs = Number(process.hrtime.bigint() - start) / 1000
        console.log(`${label.padEnd(46)} ${(totalUs / DELTAS).toFixed(3).padStart(9)} µs/call  ${(totalUs / 1000).toFixed(1).padStart(8)} ms`)
    }

    console.log(`\nPi event-path micro-benchmark — ${DELTAS} streaming deltas\n${'─'.repeat(88)}`)

    time('JSON.parse + PiAgentEventSchema.safeParse', (i) => {
        PiAgentEventSchema.safeParse(JSON.parse(rawLines[i]!))
    })
    time('PiAssistantMessageEventSchema.safeParse', (i) => {
        PiAssistantMessageEventSchema.safeParse(JSON.parse(rawLines[i]!).assistantMessageEvent)
    })
    time('logger.debug("[pi][event] message_update")', () => {
        logger.debug('[pi][event] message_update')
    })

    const accumulator = new PiMessageAccumulator()
    accumulator.handleEvent({ type: 'message_start' } as never)
    time('PiMessageAccumulator.handleEvent', (i) => {
        accumulator.handleEvent(JSON.parse(rawLines[i]!))
    })
    console.log(`${'─'.repeat(88)}\n`)
}

// ─────────────────────────────────────────────────────────────────────────────
// Live: spawn a real Pi and capture its stdout
// ─────────────────────────────────────────────────────────────────────────────

interface Capture {
    lines: string[]
    stop: () => void
}

async function capturePi(prompt: string, onChunk?: (chunk: string) => void): Promise<Capture> {
    const workdir = join(tmpdir(), `pi-measure-${Math.random().toString(36).slice(2)}`)
    rmSync(workdir, { recursive: true, force: true })
    mkdirSync(workdir, { recursive: true })

    const child = spawn('pi', ['--mode', 'rpc'], {
        cwd: workdir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
    })

    const lines: string[] = []
    let buffer = ''
    let last = 0
    const gaps: number[] = []

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
        const now = performance.now()
        if (last > 0) gaps.push(now - last)
        last = now
        onChunk?.(chunk)
        buffer += chunk
        let idx = buffer.indexOf('\n')
        while (idx >= 0) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (line.length > 0) lines.push(line)
            idx = buffer.indexOf('\n')
        }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => {})

    const send = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify(msg) + '\n')
    send({ type: 'get_state', id: '0' })
    setTimeout(() => send({ type: 'prompt', id: '1', message: prompt }), 1500)

    await new Promise<void>((resolve) => {
        const deadline = Date.now() + 240_000
        const watcher = setInterval(() => {
            if (lines.some((l) => l.includes('"turn_end"')) || Date.now() > deadline) {
                clearInterval(watcher)
                setTimeout(() => { child.kill('SIGTERM'); resolve() }, 400)
            }
        }, 100)
    })

    rmSync(workdir, { recursive: true, force: true })
    return { lines, stop: () => child.kill('SIGTERM') }
}

const ESSAY_PROMPT =
    'Write a detailed 1200 word essay about the history of sailing ships, covering the age of sail.'

function parseLines(lines: string[]): any[] {
    const events: any[] = []
    for (const line of lines) {
        try { events.push(JSON.parse(line)) } catch { /* ignore */ }
    }
    return events
}

async function measureTurn(): Promise<void> {
    const capture = await capturePi(ESSAY_PROMPT)
    const events = parseLines(capture.lines)

    const counts = new Map<string, number>()
    const bytes = new Map<string, number>()
    let parseUs = 0
    let stdoutBytes = 0

    for (const line of capture.lines) {
        stdoutBytes += Buffer.byteLength(line)
        const t0 = process.hrtime.bigint()
        const parsed = PiAgentEventSchema.safeParse(JSON.parse(line))
        parseUs += Number(process.hrtime.bigint() - t0) / 1000
        const type = parsed.success ? parsed.data.type : 'unparseable'
        counts.set(type, (counts.get(type) ?? 0) + 1)
        bytes.set(type, (bytes.get(type) ?? 0) + Buffer.byteLength(line))
    }

    const finalText = events
        .filter((e) => e?.type === 'turn_end')
        .map((e) => JSON.stringify(e?.message?.content ?? '').length)
        .pop() ?? 0

    console.log(`\n${'═'.repeat(88)}`)
    console.log('Pi turn — event volume')
    console.log('═'.repeat(88))
    console.log('event type'.padEnd(24) + 'n'.padStart(8) + 'KB'.padStart(11))
    console.log('─'.repeat(88))
    for (const [type, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
        console.log(type.padEnd(24) + String(n).padStart(8) + `${((bytes.get(type) ?? 0) / 1024).toFixed(1)}`.padStart(11))
    }
    console.log('─'.repeat(88))
    console.log(`stdout bytes          : ${(stdoutBytes / 1024).toFixed(1)} KB`)
    console.log(`schema parse time     : ${(parseUs / 1000).toFixed(1)} ms`)
    console.log(`final answer size     : ~${(finalText / 1024).toFixed(1)} KB`)
    console.log(`stdout amplification   : ${(stdoutBytes / Math.max(1, finalText)).toFixed(1)}x the answer`)
    console.log('═'.repeat(88))
}

async function measurePayload(): Promise<void> {
    const capture = await capturePi(ESSAY_PROMPT)
    const events = parseLines(capture.lines)

    const accumulator = new PiMessageAccumulator()
    let hubMessages = 0
    let hubBytes = 0
    let finalTextChars = 0
    const eventCounts = new Map<string, number>()
    const byKind = new Map<string, { n: number; bytes: number; chars: number }>()

    const record = (kind: string, bytes: number, chars: number) => {
        const row = byKind.get(kind) ?? { n: 0, bytes: 0, chars: 0 }
        row.n += 1
        row.bytes += bytes
        row.chars = Math.max(row.chars, chars)
        byKind.set(kind, row)
    }

    for (const event of events) {
        const type = event?.type ?? 'unknown'
        eventCounts.set(type, (eventCounts.get(type) ?? 0) + 1)
        for (const message of accumulator.handleEvent(event)) {
            const wire = convertAgentMessage(message, 'test/model')
            if (!wire) continue
            const size = Buffer.byteLength(JSON.stringify(wire))
            hubMessages += 1
            hubBytes += size
            if (message.type === 'text') finalTextChars = Math.max(finalTextChars, message.text.length)
            record(message.type, size, message.type === 'text' || message.type === 'reasoning' ? message.text.length : 0)
        }
        if (event?.type !== 'message_start' && event?.type !== 'message_update' && event?.type !== 'message_end') {
            for (const message of convertPiEvent(event)) {
                const wire = convertAgentMessage(message, 'test/model')
                if (!wire) continue
                hubMessages += 1
                hubBytes += Buffer.byteLength(JSON.stringify(wire))
                record(message.type, Buffer.byteLength(JSON.stringify(wire)), 0)
            }
        }
    }

    console.log(`\n${'═'.repeat(88)}`)
    console.log('CLI -> hub payload for one Pi turn')
    console.log('═'.repeat(88))
    console.log('event type'.padEnd(24) + 'n'.padStart(8))
    console.log('─'.repeat(88))
    for (const [type, n] of [...eventCounts.entries()].sort((a, b) => b[1] - a[1])) {
        console.log(type.padEnd(24) + String(n).padStart(8))
    }
    console.log('─'.repeat(88))
    console.log('agent message kind'.padEnd(24) + 'n'.padStart(6) + 'KB'.padStart(10) + 'max chars'.padStart(12))
    console.log('─'.repeat(88))
    for (const [kind, row] of [...byKind.entries()].sort((a, b) => b[1].bytes - a[1].bytes)) {
        console.log(
            kind.padEnd(24) + String(row.n).padStart(6) +
            (row.bytes / 1024).toFixed(1).padStart(10) +
            String(row.chars).padStart(12),
        )
    }
    console.log('─'.repeat(88))
    console.log(`agent messages pushed to hub : ${hubMessages}`)
    console.log(`hub payload bytes            : ${(hubBytes / 1024).toFixed(1)} KB`)
    console.log(`final text length            : ${finalTextChars} chars`)
    const textRow = byKind.get('text')
    if (textRow && finalTextChars > 0) {
        console.log(`cumulative re-send factor     : ${(textRow.bytes / finalTextChars).toFixed(1)}x the final text`)
    }
    console.log('═'.repeat(88))
}

async function measureTools(): Promise<void> {
    const capture = await capturePi(
        'Run this bash command exactly: for i in $(seq 1 400); do echo "line $i"; done . Then reply with the word done.'
    )
    const events = parseLines(capture.lines)

    const counts = new Map<string, number>()
    let toolMessages = 0
    let toolBytes = 0

    for (const event of events) {
        const type = event?.type ?? 'unknown'
        counts.set(type, (counts.get(type) ?? 0) + 1)
        if (type === 'message_start' || type === 'message_update' || type === 'message_end') continue
        for (const message of convertPiEvent(event)) {
            const wire = convertAgentMessage(message, 'test/model')
            if (!wire) continue
            toolMessages += 1
            toolBytes += Buffer.byteLength(JSON.stringify(wire))
        }
    }

    console.log(`\n${'═'.repeat(88)}`)
    console.log('Tool-using Pi turn — unthrottled agent-message volume')
    console.log('═'.repeat(88))
    for (const [type, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
        console.log(type.padEnd(24) + String(n).padStart(8))
    }
    console.log(`agent messages on the unthrottled path : ${toolMessages} (${(toolBytes / 1024).toFixed(1)} KB)`)
    console.log('═'.repeat(88))
}

async function measureStall(): Promise<void> {
    const run = async (useLogger: boolean) => {
        const gaps: number[] = []
        let last = 0
        let bytes = 0
        let pending = ''
        const started = Date.now()
        const capture = await capturePi(ESSAY_PROMPT, (chunk) => {
            const now = performance.now()
            if (last > 0) gaps.push(now - last)
            last = now
            bytes += Buffer.byteLength(chunk)

            // The production hot path: one debug line per event.
            if (!useLogger) return
            pending += chunk
            let idx = pending.indexOf('\n')
            while (idx >= 0) {
                const line = pending.slice(0, idx).trim()
                pending = pending.slice(idx + 1)
                if (line.length > 0) {
                    let type = 'unknown'
                    try {
                        const parsed = JSON.parse(line)
                        if (typeof parsed?.type === 'string') type = parsed.type
                    } catch { /* ignore */ }
                    logger.debug(`[pi][event] ${type}`)
                }
                idx = pending.indexOf('\n')
            }
        })
        void capture
        const wallMs = Date.now() - started
        gaps.sort((a, b) => a - b)
        const pct = (p: number) => (gaps.length ? gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * p))] : 0)
        return {
            bytes,
            wallMs,
            throughput: bytes / Math.max(1, wallMs),
            mean: gaps.length ? gaps.reduce((s, g) => s + g, 0) / gaps.length : 0,
            p50: pct(0.5),
            p99: pct(0.99),
        }
    }

    const withLogger = await run(true)
    const withoutLogger = await run(false)

    console.log(`\n${'═'.repeat(88)}`)
    console.log('Does the per-event sync log append stall the stream?')
    console.log('═'.repeat(88))
    console.log('metric'.padEnd(24) + 'with logger'.padStart(18) + 'without'.padStart(18))
    console.log('─'.repeat(88))
    console.log('stdout bytes'.padEnd(24) + String(withLogger.bytes).padStart(18) + String(withoutLogger.bytes).padStart(18))
    console.log('wall clock ms'.padEnd(24) + String(withLogger.wallMs).padStart(18) + String(withoutLogger.wallMs).padStart(18))
    console.log('KB/s'.padEnd(24) + (withLogger.throughput).toFixed(2).padStart(18) + (withoutLogger.throughput).toFixed(2).padStart(18))
    console.log('p50 gap ms'.padEnd(24) + withLogger.p50.toFixed(1).padStart(18) + withoutLogger.p50.toFixed(1).padStart(18))
    console.log('p99 gap ms'.padEnd(24) + withLogger.p99.toFixed(1).padStart(18) + withoutLogger.p99.toFixed(1).padStart(18))
    console.log('─'.repeat(88))
    console.log('Two separate model runs — compare throughput, not totals.')
    console.log('═'.repeat(88))
}

// ─────────────────────────────────────────────────────────────────────────────

switch (MODE) {
    case 'path':
        benchPath()
        break
    case 'turn':
        await measureTurn()
        break
    case 'payload':
        await measurePayload()
        break
    case 'tools':
        await measureTools()
        break
    case 'stall':
        await measureStall()
        break
    default:
        console.error(`Unknown mode: ${MODE}. Use turn | payload | tools | path | stall`)
        process.exit(1)
}
