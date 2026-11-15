import { afterEach } from 'vitest'

/**
 * The setup of the web tests.
 *
 * It runs in both environments: the component tests need a browser, the
 * tests of the pure logic do not. Everything below is guarded, so a test
 * file without a DOM gets the node environment instead of failing in the
 * setup - the jsdom environment costs a readlink-free but still sizeable
 * setup per file, and the suite has more logic tests than component tests.
 */
const hasDom = typeof window !== 'undefined'

if (hasDom) {
    await import('@testing-library/jest-dom/vitest')
    const { cleanup } = await import('@testing-library/react')

    afterEach(() => {
        cleanup()
    })

    // Node 25+ exposes its own Web Storage globals, which shadow jsdom's. Tests spy on
    // Storage.prototype and pass localStorage to StorageEvent, so both must be jsdom's.
    const jsdomWindow = (globalThis as typeof globalThis & { jsdom: { window: Window } }).jsdom.window
    for (const name of ['localStorage', 'sessionStorage'] as const) {
        const storage = jsdomWindow[name]
        Object.defineProperty(globalThis, name, { value: storage, configurable: true })
        Object.defineProperty(window, name, { value: storage, configurable: true })
    }

    if (!('IntersectionObserver' in globalThis)) {
        class MockIntersectionObserver implements IntersectionObserver {
            readonly root = null
            readonly rootMargin = ''
            readonly thresholds = []

            disconnect() {}
            observe() {}
            takeRecords(): IntersectionObserverEntry[] { return [] }
            unobserve() {}
        }

        Object.defineProperty(globalThis, 'IntersectionObserver', {
            value: MockIntersectionObserver,
            configurable: true
        })
        Object.defineProperty(window, 'IntersectionObserver', {
            value: MockIntersectionObserver,
            configurable: true
        })
    }

    if (typeof window.matchMedia !== 'function') {
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            configurable: true,
            value: (query: string) => ({
                matches: false,
                media: query,
                onchange: null,
                addListener() {},
                removeListener() {},
                addEventListener() {},
                removeEventListener() {},
                dispatchEvent() { return false }
            }),
        })
    }
}
