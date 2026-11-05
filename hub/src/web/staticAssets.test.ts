import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { isCompressibleMimeType, serveEmbeddedAsset, staticCacheHeaders } from './staticAssets'

describe('staticCacheHeaders', () => {
    it('never caches the service worker', () => {
        expect(staticCacheHeaders('/sw.js')['Cache-Control']).toBe('no-store, no-cache, must-revalidate')
    })

    it('revalidates the html shell so a deploy is picked up', () => {
        expect(staticCacheHeaders('/index.html')['Cache-Control']).toBe('no-cache')
        expect(staticCacheHeaders('/404.html')['Cache-Control']).toBe('no-cache')
    })

    it('caches content-hashed assets forever', () => {
        expect(staticCacheHeaders('/assets/index-DhwM3JY8.js')['Cache-Control'])
            .toBe('public, max-age=31536000, immutable')
    })

    it('keeps stable file names on a short cache', () => {
        expect(staticCacheHeaders('/assets/fonts/KaTeX_Main-Regular.ttf')['Cache-Control'])
            .toBe('public, max-age=3600')
        expect(staticCacheHeaders('/manifest.webmanifest')['Cache-Control'])
            .toBe('public, max-age=3600')
    })
})

describe('isCompressibleMimeType', () => {
    it('compresses text and json payloads', () => {
        expect(isCompressibleMimeType('text/javascript; charset=utf-8')).toBe(true)
        expect(isCompressibleMimeType('text/css; charset=utf-8')).toBe(true)
        expect(isCompressibleMimeType('application/json')).toBe(true)
        expect(isCompressibleMimeType('image/svg+xml')).toBe(true)
    })

    it('leaves binary payloads alone', () => {
        expect(isCompressibleMimeType('image/png')).toBe(false)
        expect(isCompressibleMimeType('font/woff2')).toBe(false)
    })
})

describe('serveEmbeddedAsset', () => {
    async function withAsset<T>(body: string, mimeType: string, run: (sourcePath: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), 'hapi-static-'))
        const sourcePath = join(dir, 'asset.txt')
        await writeFile(sourcePath, body)
        try {
            return await run(sourcePath)
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    }

    it('gzips text assets when the client accepts gzip', async () => {
        await withAsset('const answer = 42', 'text/javascript; charset=utf-8', async (sourcePath) => {
            const response = await serveEmbeddedAsset(
                { path: '/assets/app-AAAAAAAA.js', sourcePath, mimeType: 'text/javascript; charset=utf-8' },
                'gzip, deflate, br'
            )
            expect(response.headers.get('Content-Encoding')).toBe('gzip')
            expect(response.headers.get('Vary')).toBe('Accept-Encoding')
            const raw = new Uint8Array(await response.arrayBuffer())
            expect(zlib.gunzipSync(Buffer.from(raw)).toString('utf8')).toBe('const answer = 42')
        })
    })

    it('serves the raw bytes when the client refuses gzip', async () => {
        await withAsset('const answer = 42', 'text/javascript; charset=utf-8', async (sourcePath) => {
            const response = await serveEmbeddedAsset(
                { path: '/assets/app-AAAAAAAA.js', sourcePath, mimeType: 'text/javascript; charset=utf-8' },
                'br, deflate'
            )
            expect(response.headers.get('Content-Encoding')).toBeNull()
            expect(await response.text()).toBe('const answer = 42')
        })
    })

    it('never compresses binary assets', async () => {
        await withAsset('binary', 'image/png', async (sourcePath) => {
            const response = await serveEmbeddedAsset(
                { path: '/assets/icon-AAAAAAAA.png', sourcePath, mimeType: 'image/png' },
                'gzip'
            )
            expect(response.headers.get('Content-Encoding')).toBeNull()
            expect(response.headers.get('Content-Type')).toBe('image/png')
        })
    })
})
