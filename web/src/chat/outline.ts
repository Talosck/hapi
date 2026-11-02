import type { ChatBlock, UserTextBlock } from '@/chat/types'
import { isCliOutputText } from '@/chat/reducerCliOutput'
import type { SessionPrompt } from '@/types/api'

export type ConversationOutlineItem = {
    id: string
    targetMessageId: string
    /**
     * The hub message id of the prompt.
     *
     * The transcript is a bounded window, so a prompt outside of it cannot be
     * scrolled to: it has to be opened first, and that needs the message id.
     */
    messageId: string
    kind: 'user'
    label: string
    createdAt: number
    /**
     * The full prompt text. The label is a short preview, but the outline
     * search has to reach into the whole prompt to find anything.
     */
    searchText: string
}

const MAX_OUTLINE_LABEL_LENGTH = 96

function collapseWhitespace(value: string): string {
    return value.replace(/\s+/g, ' ').trim()
}

export function truncateOutlineLabel(value: string, maxLength = MAX_OUTLINE_LABEL_LENGTH): string {
    const normalized = collapseWhitespace(value)
    if (normalized.length <= maxLength) {
        return normalized
    }
    return `${normalized.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}

function userBlockToOutlineItem(block: UserTextBlock): ConversationOutlineItem {
    const label = truncateOutlineLabel(block.text) || 'Empty message'
    return {
        id: `outline:user-text:${block.id}`,
        targetMessageId: `user-text:${block.id}`,
        messageId: block.id,
        kind: 'user',
        label,
        createdAt: block.createdAt,
        searchText: block.text
    }
}

function isLocatableOutlineBlock(block: ChatBlock): block is UserTextBlock {
    return block.kind === 'user-text'
        && !(block.invokedAt === null && block.status !== 'failed')
}

/**
 * The identity of a prompt across its two shapes: the optimistic bubble the
 * client renders before the hub echoes it, and the stored row the hub
 * returns. Both carry the client-side `localId`, so it identifies the prompt
 * even when the message ids differ.
 */
function promptKey(id: string, localId: string | null): string {
    return localId ?? id
}

function promptToOutlineItem(prompt: SessionPrompt): ConversationOutlineItem {
    const label = truncateOutlineLabel(prompt.text) || 'Empty message'
    return {
        id: `outline:user-text:${prompt.id}`,
        targetMessageId: `user-text:${prompt.id}`,
        messageId: prompt.id,
        kind: 'user',
        label,
        createdAt: prompt.createdAt,
        searchText: prompt.text
    }
}

/**
 * A prompt the CLI wrote into the transcript is not something the operator
 * typed in the chat: the thread renders it as CLI output, so it must not show
 * up as a prompt in the outline either.
 */
function isCliOutputPrompt(prompt: SessionPrompt): boolean {
    return isCliOutputText(prompt.text, { sentFrom: prompt.sentFrom })
}

/**
 * The outline of the whole conversation.
 *
 * `prompts` is the session-wide prompt index the hub serves; it is the only
 * source that covers the parts of the conversation the transcript window does
 * not hold. `blocks` is the loaded window, which is fresher than the index
 * (it holds the optimistic bubble of a prompt that was just sent) and knows
 * which rows are still queued work, so it wins wherever both know a prompt.
 */
export function buildSessionConversationOutline(options: {
    prompts?: readonly SessionPrompt[] | null
    blocks: readonly ChatBlock[]
}): ConversationOutlineItem[] {
    const byKey = new Map<string, { item: ConversationOutlineItem; order: number }>()
    let order = 0

    const prompts = options.prompts ?? []
    for (const prompt of prompts) {
        if (isCliOutputPrompt(prompt)) {
            continue
        }
        const key = promptKey(prompt.id, prompt.localId)
        byKey.set(key, { item: promptToOutlineItem(prompt), order: order++ })
    }

    for (const block of options.blocks) {
        if (!isLocatableOutlineBlock(block)) {
            continue
        }
        const key = promptKey(block.id, block.localId)
        const existing = byKey.get(key)
        byKey.set(key, {
            item: userBlockToOutlineItem(block),
            order: existing?.order ?? order++
        })
    }

    return [...byKey.values()]
        .sort((left, right) => {
            if (left.item.createdAt !== right.item.createdAt) {
                return left.item.createdAt - right.item.createdAt
            }
            return left.order - right.order
        })
        .map((entry) => entry.item)
}

export function getConversationMessageAnchorId(messageId: string): string {
    return `hapi-message-${messageId}`
}

/**
 * Find a case-insensitive, whitespace-normalized query within one rendered
 * message part. The returned range can cross Markdown text nodes, so callers
 * can scroll to the actual matching phrase instead of centering a long card.
 */
export function findConversationMessageTextRange(anchor: HTMLElement, query: string): Range | null {
    const normalizedQuery = query.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
    if (!normalizedQuery) return null

    const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT)
    const positions: Array<{ node: Text; offset: number }> = []
    let normalizedText = ''
    let current: Node | null
    while ((current = walker.nextNode())) {
        const node = current as Text
        for (let offset = 0; offset < node.data.length; offset += 1) {
            const character = node.data[offset]!
            if (/\s/.test(character)) {
                if (normalizedText.endsWith(' ')) continue
                normalizedText += ' '
                positions.push({ node, offset })
            } else {
                const normalizedCharacter = character.toLocaleLowerCase()
                normalizedText += normalizedCharacter
                for (let normalizedOffset = 0; normalizedOffset < normalizedCharacter.length; normalizedOffset += 1) {
                    positions.push({ node, offset })
                }
            }
        }
    }

    const matchAt = normalizedText.indexOf(normalizedQuery)
    if (matchAt < 0) return null
    const start = positions[matchAt]
    const end = positions[matchAt + normalizedQuery.length - 1]
    if (!start || !end) return null

    const range = document.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset + 1)
    return range
}

/**
 * Resolve an anchor for either a rendered assistant-ui message id or a raw
 * HAPI message id. Assistant blocks append their source id after the block
 * kind (for example, `agent-text:<message-id>:0`), so a raw search result
 * does not always have the exact DOM id returned by getConversationMessageAnchorId.
 */
function getConversationMessageCandidates(messageId: string): HTMLElement[] {
    const candidates: HTMLElement[] = []
    const seen = new Set<HTMLElement>()
    const add = (element: HTMLElement | null) => {
        if (!element || seen.has(element)) return
        seen.add(element)
        candidates.push(element)
    }

    for (const element of document.querySelectorAll<HTMLElement>('[data-hapi-source-message-id]')) {
        if (element.getAttribute('data-hapi-source-message-id') === messageId) add(element)
    }

    // Per-part ids before the group-wide marker below: a block that kept both
    // its live and terminal rows only exposes the first as
    // data-hapi-source-message-id, and falling through to the group marker
    // would match the first occurrence anywhere in the joined reply.
    for (const element of document.querySelectorAll<HTMLElement>('[data-hapi-source-part-message-ids]')) {
        const partIds = element.getAttribute('data-hapi-source-part-message-ids')?.split(/\s+/) ?? []
        if (partIds.includes(messageId)) add(element)
    }

    add(document.getElementById(getConversationMessageAnchorId(messageId)))

    for (const element of document.querySelectorAll<HTMLElement>('[data-hapi-source-message-ids]')) {
        const sourceIds = element.getAttribute('data-hapi-source-message-ids')?.split(/\s+/) ?? []
        if (sourceIds.includes(messageId)) add(element)
    }

    const sourceMarker = `:${messageId}`
    for (const element of document.querySelectorAll<HTMLElement>('[id]')) {
        const candidate = element.id
        if (
            candidate.startsWith('hapi-message-')
            && (
                candidate.endsWith(sourceMarker)
                || candidate.includes(`${sourceMarker}:`)
            )
        ) {
            add(element)
        }
    }

    return candidates
}

export function findConversationMessageAnchor(messageId: string, query?: string): HTMLElement | null {
    const candidates = getConversationMessageCandidates(messageId)
    if (query) {
        const matching = candidates.find((element) => findConversationMessageTextRange(element, query) !== null)
        if (matching) return matching
    }
    return candidates[0] ?? null
}
