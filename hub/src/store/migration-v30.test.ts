import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './index'

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('schema migration v29 to v30', () => {
    it('adds the stream key column and its index', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v29-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        new Store(dbPath).close()
        const legacy = new Database(dbPath)
        legacy.exec(`
            DROP INDEX idx_messages_stream_key;
            PRAGMA user_version = 29;
        `)
        legacy.close()

        const migrated = new Store(dbPath)
        const internalDb = (migrated as unknown as { db: Database }).db
        const version = internalDb.prepare('PRAGMA user_version').get() as { user_version: number }
        const columns = (internalDb.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>)
            .map((row) => row.name)
        const plan = internalDb.prepare(`
            EXPLAIN QUERY PLAN
            SELECT id FROM messages
            WHERE session_id = ?
              AND stream_key = ?
        `).all('session-id', 'reasoning:stream-1') as Array<{ detail: string }>

        expect(version.user_version).toBe(31)
        expect(columns).toContain('stream_key')
        expect(plan.some((row) => row.detail.includes('idx_messages_stream_key'))).toBe(true)
        migrated.close()
    })

    it('keeps existing messages when it runs', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v29-messages-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        new Store(dbPath).close()
        const legacy = new Database(dbPath)
        legacy.exec(`
            DROP INDEX idx_messages_stream_key;
            PRAGMA user_version = 29;
        `)
        legacy.close()

        const migrated = new Store(dbPath)
        const internalDb = (migrated as unknown as { db: Database }).db
        internalDb.prepare(`
            INSERT INTO sessions (id, namespace, created_at, updated_at)
            VALUES ('session-1', 'default', 1, 1)
        `).run()
        internalDb.prepare(`
            INSERT INTO messages (id, session_id, content, created_at, seq, delivery_state)
            VALUES ('message-1', 'session-1', '{"role":"user","content":{"type":"text","text":"hi"}}', 1, 1, 'queued')
        `).run()
        const migratedVersion = internalDb.prepare('PRAGMA user_version').get() as { user_version: number }
        const rows = internalDb.prepare('SELECT id, stream_key FROM messages').all() as Array<{ id: string; stream_key: string | null }>
        migrated.close()

        expect(migratedVersion.user_version).toBe(31)
        expect(rows).toEqual([{ id: 'message-1', stream_key: null }])
    })

    it('leaves the database integrity intact', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-migration-v29-integrity-'))
        tempDirs.push(dir)
        const dbPath = join(dir, 'hapi.db')

        new Store(dbPath).close()
        const legacy = new Database(dbPath)
        legacy.exec('PRAGMA user_version = 29')
        legacy.close()

        const migrated = new Store(dbPath)
        const internalDb = (migrated as unknown as { db: Database }).db
        const integrity = internalDb.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>
        migrated.close()

        expect(integrity).toEqual([{ integrity_check: 'ok' }])
    })
})

describe('schema migration v30 to v31', () => {
    it('upgrades timestamp-era history to a read baseline exactly once', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-read-migration-'))
        tempDirs.push(dir)
        const path = join(dir, 'hub.db')
        const before = new Store(path)
        const id = before.sessions.getOrCreateSession('s', {}, null, 'default').id
        const reply = { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'history' } } }
        before.messages.addMessage(id, reply, 'old')
        before.close()
        const legacy = new Database(path)
        for (const column of ['content_revision', 'read_revision', 'read_state_version', 'manual_unread']) {
            legacy.exec(`ALTER TABLE sessions DROP COLUMN ${column}`)
        }
        legacy.exec('ALTER TABLE messages DROP COLUMN content_revision; PRAGMA user_version = 30;')
        legacy.close()
        const migrated = new Store(path)
        expect(migrated.sessions.getSession(id)?.readState).toEqual({ readRevision: 0, manualUnread: false, version: 0 })
        expect(migrated.sessions.getSession(id)?.contentRevision).toBe(0)
        expect(migrated.messages.getMessages(id)).toHaveLength(1)
        migrated.messages.addMessage(id, reply, 'new')
        migrated.close()
        const restarted = new Store(path)
        expect(restarted.sessions.getSession(id)?.contentRevision).toBe(1)
        expect(restarted.sessions.getSession(id)?.readState?.readRevision).toBe(0)
        restarted.close()
    })

    it('gives a database that came from upstream the stream key it never had', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-read-migration-stream-'))
        tempDirs.push(dir)
        const path = join(dir, 'hub.db')
        const before = new Store(path)
        const id = before.sessions.getOrCreateSession('s', {}, null, 'default').id
        before.messages.addMessage(
            id,
            { role: 'user', content: { type: 'text', text: 'hi' } },
            'old'
        )
        before.close()
        const legacy = new Database(path)
        legacy.exec('ALTER TABLE messages DROP COLUMN stream_key; PRAGMA user_version = 30;')
        legacy.close()

        const migrated = new Store(path)
        const internalDb = (migrated as unknown as { db: Database }).db
        const version = internalDb.prepare('PRAGMA user_version').get() as { user_version: number }
        const columns = (internalDb.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>)
            .map((row) => row.name)
        const plan = internalDb.prepare(`
            EXPLAIN QUERY PLAN
            SELECT id FROM messages
            WHERE session_id = ?
              AND stream_key = ?
        `).all(id, 'reasoning:stream-1') as Array<{ detail: string }>
        const rows = internalDb.prepare('SELECT id, stream_key FROM messages').all() as Array<{ id: string; stream_key: string | null }>
        migrated.close()

        expect(version.user_version).toBe(31)
        expect(columns).toContain('stream_key')
        expect(plan.some((row) => row.detail.includes('idx_messages_stream_key'))).toBe(true)
        expect(rows).toEqual([{ id: expect.any(String), stream_key: null }])
    })
})
