import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentBackend, PermissionRequest, PermissionResponse } from '@/agent/types'
import type { PermissionMode } from '@hapi/protocol/types'
import { deriveToolInput, deriveToolName } from '@/agent/utils'
import { logger } from '@/ui/logger'
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests'
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type AutoApprovalRuleSet,
    type PendingPermissionRequest,
    type PermissionCompletion
} from './BasePermissionHandler'

export interface AcpPermissionResponseMessage {
    id: string
    approved: boolean
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    reason?: string
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>
}

export type UserAnswer = {
    decision: NonNullable<AcpPermissionResponseMessage['decision']>
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>
}

export type AcpPermissionHandlerOptions = {
    /**
     * Handles a permission RPC whose request id is not a pending
     * `session/request_permission` (for example an ACP `elicitation/create`
     * questionnaire that shares HAPI's permission transport). Returns true
     * when the response was consumed.
     */
    handleMissingResponse?: (response: AcpPermissionResponseMessage) => Promise<boolean>
    // Agents that title requests with free text (agy: the command
    // line) turn off the HAPI tool-name hints, which could match it.
    autoApprovalRules?: AutoApprovalRuleSet
    // A long-lived agent process outlives mode switches, so automatic
    // approvals must not leave standing grants behind.
    autoApproveOnce?: boolean
    // Questions need the user's answer in every mode.
    requiresUser?: (request: PermissionRequest) => boolean
    // Called when a request starts waiting for the user; the returned
    // callback runs once it is answered (agents timing their own work).
    onUserWait?: () => () => void
    // Called synchronously when a permission 'abort' decision cancels the
    // prompt through the backend directly (never via the launcher's abort
    // handler). Flavors that track cancels — e.g. dsh's implicit session-end
    // detection on custom wrappers that close the session on session/cancel —
    // use this to arm their detector for that cancel.
    onCancelIssued?: () => void
    // Optional per-request auto-approval override evaluated when `requiresUser` is false.
    resolveAutoApproval?: (
        request: PermissionRequest,
        mode: PermissionMode | undefined
    ) => AutoApprovalDecision | null
}

const ALLOW_OPTION_KINDS = ['allow_always', 'allow_once']
const REJECT_OPTION_KINDS = ['reject_once', 'reject_always']

function pickOptionId(request: PermissionRequest, preferredKinds: string[]): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind)
        if (match) return match.optionId
    }
    return null
}

/**
 * The option an approval falls back to when the agent published no allow
 * option of its own. A reject option is never a candidate: answering "the
 * user picked the reject option" for an approval would deny the tool.
 */
function pickFallbackAllowOptionId(request: PermissionRequest): string | null {
    return request.options.find((option) => !REJECT_OPTION_KINDS.includes(option.kind))?.optionId ?? null
}

function mapDecisionToOutcome(
    request: PermissionRequest,
    decision: AcpPermissionResponseMessage['decision']
): PermissionResponse {
    if (decision === 'abort') return { outcome: 'cancelled' }
    if (decision === 'approved_for_session') {
        const optionId = pickOptionId(request, ALLOW_OPTION_KINDS) ?? pickFallbackAllowOptionId(request)
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    if (decision === 'approved') {
        const optionId = pickOptionId(request, ['allow_once', 'allow_always']) ?? pickFallbackAllowOptionId(request)
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    // A denial must never resolve to an allow option: the tool would run
    // after the user said no. Without a reject option the request is
    // cancelled, which the agent reads as "not granted".
    const optionId = pickOptionId(request, REJECT_OPTION_KINDS)
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
}

/** Shared HAPI permission bridge for ACP agents with one-shot choices. */
export class AcpPermissionHandler extends BasePermissionHandler<AcpPermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()
    private readonly userWaitEnds = new Map<string, () => void>()
    private readonly userQuestions = new Map<string, (answer: UserAnswer) => void>()
    // Clients hide a pending request whose id was already completed.
    private readonly usedIds = new Set<string>()

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionMode | undefined,
        private readonly options: AcpPermissionHandlerOptions = {}
    ) {
        super(session)
        settleRequestsOfPreviousAgentProcess(this.backend, session)
        this.backend.onPermissionRequest((request) => this.handlePermissionRequest(request))
    }

    private handlePermissionRequest(request: PermissionRequest): void {
        const toolName = deriveToolName({
            title: request.title,
            kind: request.kind,
            rawInput: request.rawInput
        })
        const toolInput = deriveToolInput(request)
        const mode = this.getPermissionMode()
        const autoDecision = this.options.requiresUser?.(request)
            ? null
            : (
                this.options.resolveAutoApproval?.(request, mode)
                ?? this.resolveAutoApprovalDecision(
                    mode,
                    toolName,
                    request.toolCallId,
                    this.options.autoApprovalRules
                )
            )
        if (autoDecision) {
            const decision = this.options.autoApproveOnce && autoDecision === 'approved_for_session'
                ? 'approved'
                : autoDecision
            void this.autoApprove(request, toolName, toolInput, decision)
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.usedIds.add(request.id)
        this.startUserWait(request.id)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId)
        logger.debug(`[ACP] Permission request queued for ${toolName} (${request.id})`)
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        const timestamp = Date.now()
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: {
                ...currentState.completedRequests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: toolInput,
                    createdAt: timestamp,
                    completedAt: timestamp,
                    status: 'approved',
                    decision
                }
            }
        }))
    }

    /**
     * A question the agent asks the user, shown as `toolName` with `input`.
     * Never answered automatically, whatever the permission mode.
     */
    askUser(id: string, toolName: string, input: unknown, toolCallId?: string): Promise<UserAnswer> {
        return new Promise((resolve) => {
            this.userQuestions.set(id, resolve)
            this.usedIds.add(id)
            this.startUserWait(id)
            this.addPendingRequest(id, toolName, input, { resolve: () => {}, reject: () => {} }, toolCallId)
        })
    }

    protected async handlePermissionResponse(
        response: AcpPermissionResponseMessage,
        pending: PendingPermissionRequest<void>
    ): Promise<PermissionCompletion> {
        const question = this.userQuestions.get(response.id)
        if (question) {
            this.userQuestions.delete(response.id)
            const decision = response.decision ?? (response.approved ? 'approved' : 'denied')
            this.endUserWait(response.id)
            question(response.answers ? { decision, answers: response.answers } : { decision })
            pending.resolve()
            return {
                status: response.approved ? 'approved' : 'denied',
                decision,
                reason: response.reason,
                answers: response.answers
            }
        }
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')

        if (decision === 'abort' && request) {
            this.options.onCancelIssued?.()
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        }
        this.endUserWait(response.id)
        pending.resolve()

        return {
            status: response.approved ? 'approved' : 'denied',
            decision,
            reason: response.reason
        }
    }

    protected async handleMissingPendingResponse(response: AcpPermissionResponseMessage): Promise<void> {
        if (this.options.handleMissingResponse && await this.options.handleMissingResponse(response)) {
            return
        }
        logger.debug('[ACP] Permission response received for unknown request', response.id)
    }

    private startUserWait(id: string): void {
        const end = this.options.onUserWait?.()
        if (end) this.userWaitEnds.set(id, end)
    }

    private endUserWait(id: string): void {
        const end = this.userWaitEnds.get(id)
        this.userWaitEnds.delete(id)
        end?.()
    }

    /** Whether a request with this id is open or was already shown. */
    isUsed(id: string): boolean {
        return this.usedIds.has(id) || this.pendingRequests.has(id)
    }

    hasPendingRequests(): boolean {
        return this.pendingBackendRequests.size > 0 || this.userQuestions.size > 0
    }

    async cancelAll(reason: string): Promise<void> {
        // Questions first: answering them cannot fail, while a permission
        // reply can throw once the agent process is gone.
        const questions = Array.from(this.userQuestions.entries())
        this.userQuestions.clear()
        for (const [id, answer] of questions) {
            this.endUserWait(id)
            answer({ decision: 'abort' })
        }

        // Only the requests this handler registered may be canceled. The
        // session's request map is shared: another subsystem can publish its
        // own request there (MiniMax Code's ask_user questionnaire does), and
        // those requests are not turn-scoped — the agent ends its turn right
        // after raising them, so canceling them here would kill a card the
        // user has not answered yet.
        const ownedIds = new Set([
            ...this.pendingRequests.keys(),
            ...this.pendingBackendRequests.keys()
        ])

        const pending = Array.from(this.pendingBackendRequests.values())
        this.pendingBackendRequests.clear()
        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' })
            this.endUserWait(request.id)
        }
        this.cancelPendingRequests({
            completedReason: reason,
            rejectMessage: reason,
            decision: 'abort',
            filter: (_toolName, id) => ownedIds.has(id)
        })
    }
}
