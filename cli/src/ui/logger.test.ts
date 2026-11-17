import { describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTimestampForLogEntry, createTimestampForFilename, pruneOldLogFiles } from './logger'

describe('logger timestamps', () => {
    it('formats a log entry timestamp in the local timezone', () => {
        // 2026-10-25T14:30:45.123Z — the exact instant matters less than the
        // shape: a 24h clock with milliseconds.
        const stamp = createTimestampForLogEntry(new Date('2026-10-25T14:30:45.123Z'))
        expect(stamp).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/)
    })

    it('formats a filename timestamp with the date and time', () => {
        const stamp = createTimestampForFilename(new Date('2026-10-25T14:30:45.123Z'))
        expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-pid-\d+$/)
    })

    it('returns the same value for the same instant on repeated calls', () => {
        const date = new Date('2026-10-25T14:30:45.123Z')
        expect(createTimestampForLogEntry(date)).toBe(createTimestampForLogEntry(date))
        expect(createTimestampForFilename(date)).toBe(createTimestampForFilename(date))
    })

    it('keeps a cached formatter in sync with the system timezone', () => {
        // The formatter is cached at module load. If the timezone changed
        // afterwards, the cached formatter would keep formatting in the old
        // zone — the timestamp must still agree with a fresh formatter.
        const date = new Date('2026-10-25T14:30:45.123Z')
        const fresh = new Intl.DateTimeFormat('en-US', {
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            fractionalSecondDigits: 3,
        }).format(date)
        expect(createTimestampForLogEntry(date)).toBe(fresh)
    })
})

describe('pruneOldLogFiles', () => {
    const DAY_MS = 24 * 60 * 60 * 1000

    function makeLogsDir(files: Array<[name: string, ageDays: number]>): string {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-logs-'))
        for (const [name, ageDays] of files) {
            const path = join(dir, name)
            writeFileSync(path, 'log line\n')
            const at = new Date(Date.now() - ageDays * DAY_MS)
            utimesSync(path, at, at)
        }
        return dir
    }

    it('removes expired session and runner logs, keeps fresh ones', () => {
        const dir = makeLogsDir([
            ['2026-01-01-00-00-00-pid-999999.log', 30],
            ['2026-01-02-00-00-00-pid-999998-runner.log', 30],
            ['2026-02-01-00-00-00-pid-999997.log', 0],
        ])
        try {
            expect(pruneOldLogFiles({ logsDir: dir })).toBe(2)
            expect(readdirSync(dir)).toEqual(['2026-02-01-00-00-00-pid-999997.log'])
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('keeps an expired file whose process is still running', () => {
        // Unlinking it would only make the live writer recreate it empty.
        const dir = makeLogsDir([[`old-pid-${process.pid}.log`, 30]])
        try {
            expect(pruneOldLogFiles({ logsDir: dir })).toBe(0)
            expect(readdirSync(dir)).toHaveLength(1)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('ignores non-log files and a missing directory', () => {
        const dir = makeLogsDir([['notes.txt', 30]])
        try {
            expect(pruneOldLogFiles({ logsDir: dir })).toBe(0)
            expect(readdirSync(dir)).toEqual(['notes.txt'])
            expect(pruneOldLogFiles({ logsDir: join(dir, 'missing') })).toBe(0)
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
