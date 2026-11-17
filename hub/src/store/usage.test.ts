import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from './index'
import { USAGE_EVENT_RETENTION_DAYS, pruneUsageEvents } from './usage'

const MS_PER_DAY = 24 * 60 * 60 * 1000

function createSession(store: Store): string {
    return store.sessions.getOrCreateSession('t', { path: '/tmp' }, null, 'default').id
}

function insertUsageEvent(db: Database, sessionId: string, sourceKey: string, createdAt: number): void {
    db.prepare(`
        INSERT INTO usage_events (
            session_id, source_key, source_seq, created_at, agent, model, kind,
            input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
        ) VALUES (?, ?, 1, ?, 'claude', 'sonnet', 'cumulative', 10, 20, 0, 0)
    `).run(sessionId, sourceKey, createdAt)
}

describe('pruneUsageEvents', () => {
    it('deletes rows older than the retention window and keeps newer ones', () => {
        const store = new Store(':memory:')
        const db = (store as unknown as { db: Database }).db
        const sessionId = createSession(store)
        const now = Date.UTC(2026, 10, 17)
        insertUsageEvent(db, sessionId, 'old', now - (USAGE_EVENT_RETENTION_DAYS + 1) * MS_PER_DAY)
        insertUsageEvent(db, sessionId, 'edge', now - USAGE_EVENT_RETENTION_DAYS * MS_PER_DAY)
        insertUsageEvent(db, sessionId, 'fresh', now - MS_PER_DAY)

        expect(pruneUsageEvents(db, now)).toBe(1)
        const remaining = db
            .prepare('SELECT source_key FROM usage_events ORDER BY source_key')
            .all() as Array<{ source_key: string }>
        expect(remaining.map((row) => row.source_key)).toEqual(['edge', 'fresh'])
    })

    it('is a no-op when every row is inside the window', () => {
        const store = new Store(':memory:')
        const db = (store as unknown as { db: Database }).db
        const sessionId = createSession(store)
        const now = Date.UTC(2026, 10, 17)
        insertUsageEvent(db, sessionId, 'fresh', now - MS_PER_DAY)

        expect(pruneUsageEvents(db, now)).toBe(0)
        expect(db.prepare('SELECT count(*) AS n FROM usage_events').get()).toEqual({ n: 1 })
    })
})
