import { z } from 'zod'
import { AGENT_FLAVORS, getPermissionModesForFlavor } from './flavors'

// Re-exported for importers of '@hapi/protocol/modes'.
export {
    AGENT_FLAVORS,
    CREATABLE_AGENT_FLAVORS,
    Flavors,
    STEERING_SUPPORTED_FLAVORS,
    getPermissionModesForFlavor,
    hasActiveSteeringTurn,
    isPermissionModeAllowedForFlavor,
    isSteeringSupportedForFlavor,
    isSteeringSupportedForSession
} from './flavors'
export type { AgentFlavor, PermissionModeOf } from './flavors'

/**
 * @description The legacy payload type identifier used for all generic agent messages.
 * Changing this value will affect the communication schema between CLI, Hub, and Web.
 * A migration plan is required if this literal is ever modified.
 */
export const AGENT_MESSAGE_PAYLOAD_TYPE = 'codex' as const

export const AgentFlavorSchema = z.enum(AGENT_FLAVORS)

export const CODEX_COLLABORATION_MODES = ['default', 'plan'] as const
export type CodexCollaborationMode = typeof CODEX_COLLABORATION_MODES[number]

/**
 * MiniMax Code (`mcode`) exposes its own permission policy over ACP as the
 * `permissionMode` config option: `default` (Ask), `auto` (Auto) and
 * `bypassPermissions` (Full access). `plan` is the agent's separate ACP
 * session mode (`session/set_mode`), which researches and prepares a plan
 * before making changes.
 */
export const MCODE_PERMISSION_MODES = ['default', 'auto', 'bypassPermissions', 'plan'] as const
export type McodePermissionMode = typeof MCODE_PERMISSION_MODES[number]

export const PERMISSION_MODES = [
    'default',
    'acceptEdits',
    'auto',
    'bypassPermissions',
    'plan',
    'ask',
    'debug',
    'autoReview',
    'read-only',
    'safe-yolo',
    'yolo',
    'request-review',
    'always-proceed'
] as const
export type PermissionMode = typeof PERMISSION_MODES[number]


export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
    default: 'Default',
    acceptEdits: 'Accept Edits',
    auto: 'Auto',
    plan: 'Plan Mode',
    ask: 'Ask Mode',
    debug: 'Debug Mode',
    autoReview: 'Auto',
    bypassPermissions: 'Yolo',
    'read-only': 'Read Only',
    'safe-yolo': 'Safe Yolo',
    yolo: 'Yolo',
    'request-review': 'Request Review',
    'always-proceed': 'Always Proceed'
}

export type PermissionModeTone = 'neutral' | 'info' | 'warning' | 'danger'

export const PERMISSION_MODE_TONES: Record<PermissionMode, PermissionModeTone> = {
    default: 'neutral',
    acceptEdits: 'warning',
    auto: 'warning',
    plan: 'info',
    ask: 'info',
    debug: 'info',
    autoReview: 'warning',
    bypassPermissions: 'danger',
    'read-only': 'warning',
    'safe-yolo': 'warning',
    yolo: 'danger',
    'request-review': 'neutral',
    'always-proceed': 'danger'
}

export type PermissionModeOption = {
    mode: PermissionMode
    label: string
    tone: PermissionModeTone
}

export type CodexCollaborationModeOption = {
    mode: CodexCollaborationMode
    label: string
}

export const CODEX_COLLABORATION_MODE_LABELS: Record<CodexCollaborationMode, string> = {
    default: 'Default',
    plan: 'Plan'
}

/**
 * The wording an agent uses for a permission mode.
 *
 * Most agents share the catalog's wording. MiniMax Code names its own modes
 * Ask, Auto and Full access, and a user who reads "Yolo" in HAPI and "Ask"
 * in the agent's own window has to work out that both mean the same thing.
 *
 * The web localizes these names; the native clients render the english text
 * (localization is layered above the catalog, see the iOS port).
 */
export const PERMISSION_MODE_FLAVOR_LABELS: Record<string, Partial<Record<PermissionMode, string>>> = {
    mcode: {
        default: 'Ask',
        auto: 'Auto',
        bypassPermissions: 'Full access',
        plan: 'Plan'
    }
}

/**
 * The localization key of a mode's wording, for the flavors that name their
 * modes themselves.
 *
 * The catalog above holds the english text, which the native clients render
 * as it is. The web shows the wording in the reader's own language, so it
 * needs a key to translate rather than a text to print.
 *
 * The two catalogs answer the same question in two media, so they are keyed
 * the same way and hold the same modes: a mode that appears in one and not in
 * the other would leave a client without a wording for it.
 */
export const PERMISSION_MODE_FLAVOR_LABEL_KEYS: Record<string, Partial<Record<PermissionMode, string>>> = {
    mcode: {
        default: 'permissionMode.ask',
        auto: 'permissionMode.auto',
        bypassPermissions: 'permissionMode.fullAccess',
        plan: 'permissionMode.plan'
    }
}

export function getPermissionModeLabel(mode: PermissionMode, flavor?: string | null): string {
    return PERMISSION_MODE_FLAVOR_LABELS[flavor ?? '']?.[mode] ?? PERMISSION_MODE_LABELS[mode]
}

export function getPermissionModeTone(mode: PermissionMode): PermissionModeTone {
    return PERMISSION_MODE_TONES[mode]
}

export function getCodexCollaborationModeLabel(mode: CodexCollaborationMode): string {
    return CODEX_COLLABORATION_MODE_LABELS[mode]
}

export function getPermissionModeOptionsForFlavor(flavor?: string | null): PermissionModeOption[] {
    return getPermissionModesForFlavor(flavor).map((mode) => ({
        mode,
        label: getPermissionModeLabel(mode, flavor),
        tone: getPermissionModeTone(mode)
    }))
}

export function getCodexCollaborationModeOptions(): CodexCollaborationModeOption[] {
    return CODEX_COLLABORATION_MODES.map((mode) => ({
        mode,
        label: getCodexCollaborationModeLabel(mode)
    }))
}

export type SteeringSessionMetadata = {
    flavor?: string | null
    cursorSessionId?: string | null
    cursorSessionProtocol?: 'acp' | 'stream-json' | null
    agyProtocol?: 'acp' | null
}

export type SteeringSessionState = {
    metadata?: SteeringSessionMetadata | null
    thinking?: boolean
    agentState?: { steeringActive?: boolean | null } | null
}

export type SteeringCapability = {
    activeTurnState: 'thinking' | 'steeringActive'
    supportsSession?: (metadata: SteeringSessionMetadata) => boolean
}
