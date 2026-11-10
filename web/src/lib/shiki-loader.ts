import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import type { HighlighterCore } from 'shiki/core'

// Functions, not started imports: plain messages and unsupported fences fetch no grammars.
const languages = {
    shellscript: () => import('@shikijs/langs/shellscript'),
    powershell: () => import('@shikijs/langs/powershell'),
    json: () => import('@shikijs/langs/json'),
    yaml: () => import('@shikijs/langs/yaml'),
    toml: () => import('@shikijs/langs/toml'),
    xml: () => import('@shikijs/langs/xml'),
    ini: () => import('@shikijs/langs/ini'),
    markdown: () => import('@shikijs/langs/markdown'),
    html: () => import('@shikijs/langs/html'),
    css: () => import('@shikijs/langs/css'),
    scss: () => import('@shikijs/langs/scss'),
    javascript: () => import('@shikijs/langs/javascript'),
    typescript: () => import('@shikijs/langs/typescript'),
    jsx: () => import('@shikijs/langs/jsx'),
    tsx: () => import('@shikijs/langs/tsx'),
    sql: () => import('@shikijs/langs/sql'),
    graphql: () => import('@shikijs/langs/graphql'),
    c: () => import('@shikijs/langs/c'),
    rust: () => import('@shikijs/langs/rust'),
    go: () => import('@shikijs/langs/go'),
    java: () => import('@shikijs/langs/java'),
    kotlin: () => import('@shikijs/langs/kotlin'),
    python: () => import('@shikijs/langs/python'),
    php: () => import('@shikijs/langs/php'),
    swift: () => import('@shikijs/langs/swift'),
    csharp: () => import('@shikijs/langs/csharp'),
    docker: () => import('@shikijs/langs/dockerfile'),
    make: () => import('@shikijs/langs/make'),
    diff: () => import('@shikijs/langs/diff'),
} as const

type LanguageName = keyof typeof languages
type Grammar = Awaited<ReturnType<(typeof languages)[LanguageName]>>['default'][number]

let highlighterPromise: Promise<HighlighterCore> | null = null
// Grammar registration is order sensitive: shiki compiles a grammar against the
// scopes it already knows, so the same grammar set registered in a different
// order highlights differently. Loading them one by one in parallel lets the
// module resolution decide that order, which makes the colors drift between
// runs. A queue plus one batch per request keeps the order deterministic.
let loadQueue: Promise<unknown> = Promise.resolve()

function getCore(): Promise<HighlighterCore> {
    if (!highlighterPromise) {
        highlighterPromise = createHighlighterCore({
            themes: [import('@shikijs/themes/github-light'), import('@shikijs/themes/github-dark')],
            langs: [],
            engine: createJavaScriptRegexEngine({ forgiving: true }),
        }).catch((error) => {
            highlighterPromise = null
            throw error
        })
    }
    return highlighterPromise
}

/**
 * Shiki compiles a grammar by writing rule ids into it, and it keeps the
 * grammar object it compiled - the one the language package exports. Every
 * highlighter that loads the same package therefore shares a grammar that
 * already carries another highlighter's rule ids, and the second one
 * highlights differently. Compiling a copy of every grammar keeps each
 * highlighter independent of the others.
 */
function copyGrammars(grammars: Grammar[]): Grammar[] {
    return grammars.map((grammar) => structuredClone(grammar))
}

async function loadLanguages(highlighter: HighlighterCore, requested: LanguageName[]): Promise<void> {
    const missing = requested.filter((name) => !highlighter.getLoadedLanguages().includes(name))
    if (missing.length === 0) return
    const modules = await Promise.all(missing.map((name) => languages[name]()))
    await highlighter.loadLanguage(copyGrammars(modules.flatMap((module) => module.default)))
}

export async function getLanguageHighlighter(language: string): Promise<HighlighterCore | null> {
    if (!Object.hasOwn(languages, language)) return null
    const highlighter = await getCore()
    // Markdown grammars can embed any of the previously supported languages.
    // Keep those colors identical; only an actual Markdown fence pays this cost.
    const required: LanguageName[] = language === 'markdown'
        ? Object.keys(languages) as LanguageName[]
        : [language as LanguageName]
    const loading = loadQueue.then(() => loadLanguages(highlighter, required))
    loadQueue = loading.catch(() => {})
    await loading
    return highlighter
}
