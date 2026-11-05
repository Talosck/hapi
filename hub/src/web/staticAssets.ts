import type { EmbeddedWebAsset } from './embeddedAssets.generated';
import { acceptsGzip } from './sseCompression';

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;
const ONE_HOUR_SECONDS = 60 * 60;

// Vite emits content-hashed file names (`index-DhwM3JY8.js`). Only those may be
// cached forever: a stable name would keep serving a stale file after a deploy.
const HASHED_FILE_NAME = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

const COMPRESSIBLE_MIME = /^(text\/|application\/(json|javascript|xml|manifest\+json)|image\/svg\+xml)/;

/** Cache policy for one static asset path. */
export function staticCacheHeaders(path: string): Record<string, string> {
    if (path === '/sw.js') {
        // The service worker decides when a new build is picked up. A cached
        // copy would pin the client to the previous bundle forever.
        return {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'CDN-Cache-Control': 'no-store',
            'Cloudflare-CDN-Cache-Control': 'no-store'
        };
    }
    if (path.endsWith('.html')) {
        // The SPA shell names the current asset hashes, so it must be
        // revalidated instead of cached.
        return { 'Cache-Control': 'no-cache' };
    }
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (HASHED_FILE_NAME.test(name)) {
        return { 'Cache-Control': `public, max-age=${ONE_YEAR_SECONDS}, immutable` };
    }
    return { 'Cache-Control': `public, max-age=${ONE_HOUR_SECONDS}` };
}

export function isCompressibleMimeType(mimeType: string): boolean {
    return COMPRESSIBLE_MIME.test(mimeType);
}

const gzipCache = new Map<string, Uint8Array>();

/**
 * Compress once per asset and keep the bytes. The entry chunk is ~2.6 MB raw
 * and ~740 KB gzipped, and it is requested on every page load; compressing on
 * demand costs one pass over the file instead of a transfer of the raw bytes.
 */
export async function gzipAssetBytes(assetPath: string, sourcePath: string): Promise<Uint8Array> {
    const cached = gzipCache.get(assetPath);
    if (cached) return cached;
    const raw = new Uint8Array(await Bun.file(sourcePath).arrayBuffer());
    const compressed = Bun.gzipSync(raw, { level: 6 });
    gzipCache.set(assetPath, compressed);
    return compressed;
}

/** Serve one embedded web asset with compression and cache policy applied. */
export async function serveEmbeddedAsset(
    asset: EmbeddedWebAsset,
    acceptEncoding: string | undefined
): Promise<Response> {
    const headers: Record<string, string> = {
        'Content-Type': asset.mimeType,
        ...staticCacheHeaders(asset.path)
    };

    if (isCompressibleMimeType(asset.mimeType)) {
        // Shared caches must key on the encoding, otherwise a gzip body could
        // be handed to a client that cannot read it.
        headers['Vary'] = 'Accept-Encoding';
        if (acceptsGzip(acceptEncoding)) {
            headers['Content-Encoding'] = 'gzip';
            return new Response(await gzipAssetBytes(asset.path, asset.sourcePath), { headers });
        }
    }

    return new Response(Bun.file(asset.sourcePath), { headers });
}
