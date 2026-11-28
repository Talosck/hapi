import { describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { AgentState } from '@/api/types'
import type { ApiSessionClient } from '@/api/apiSession'
import type { PermissionMode } from '@hapi/protocol/types'
import { AcpPermissionHandler, type AcpPermissionResponseMessage } from './AcpPermissionHandler'

describe('AcpPermissionHandler missing-response hook', () => {
    it('routes responses without a pending ACP permission to the hook', async () => {
        let permissionRpc: ((response: AcpPermissionResponseMessage) => Promise<void>) | null = null;
        let state: AgentState = { requests: {}, completedRequests: {} };

        const client = {
            rpcHandlerManager: {
                registerHandler(method: string, handler: (response: AcpPermissionResponseMessage) => Promise<void>) {
                    if (method === RPC_METHODS.Permission) {
                        permissionRpc = handler;
                    }
                }
            },
            updateAgentState(handler: (current: AgentState) => AgentState) {
                state = handler(state);
            }
        };

        const backend = {
            onPermissionRequest: vi.fn(),
            respondToPermission: vi.fn(async () => {})
        } as unknown as AgentBackend;

        const handleMissingResponse = vi.fn(async () => true);
        new AcpPermissionHandler(
            client as never,
            backend,
            () => 'default',
            { handleMissingResponse }
        );

        const response: AcpPermissionResponseMessage = {
            id: 'ask-user-1',
            approved: true,
            answers: { '0': ['Alpha'] }
        };

        await permissionRpc!(response);

        expect(handleMissingResponse).toHaveBeenCalledWith(response);
        expect(backend.respondToPermission).not.toHaveBeenCalled();
        expect(state).toEqual({ requests: {}, completedRequests: {} });
    });
});

describe('AcpPermissionHandler decision mapping', () => {
    function createHandler(options: PermissionRequest['options']) {
        let state: AgentState = { requests: {}, completedRequests: {} };
        let onPermissionRequest: ((request: PermissionRequest) => void) | null = null;
        let permissionRpc: ((response: AcpPermissionResponseMessage) => Promise<void>) | null = null;

        const client = {
            rpcHandlerManager: {
                registerHandler(method: string, handler: (response: AcpPermissionResponseMessage) => Promise<void>) {
                    if (method === RPC_METHODS.Permission) {
                        permissionRpc = handler;
                    }
                }
            },
            updateAgentState(handler: (current: AgentState) => AgentState) {
                state = handler(state);
            }
        };

        const backend = {
            onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => {
                onPermissionRequest = handler;
            }),
            respondToPermission: vi.fn(async () => {})
        } as unknown as AgentBackend;

        new AcpPermissionHandler(client as never, backend, () => 'default');
        onPermissionRequest!({
            id: 'acp-request-1',
            sessionId: 'acp-session-1',
            toolCallId: 'call-1',
            title: 'Bash',
            options
        });

        return { client, backend, respond: (response: AcpPermissionResponseMessage) => permissionRpc!(response) };
    }

    it('never resolves a denial to an allow option', async () => {
        // An agent that publishes no reject option must not make "deny" pick
        // the first (allow) option: the tool would run after the user said no.
        const { respond, backend } = createHandler([
            { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow' }
        ]);

        await respond({ id: 'acp-request-1', approved: false, decision: 'denied' });

        expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-session-1',
            expect.anything(),
            { outcome: 'cancelled' }
        );
    });

    it('resolves a denial to the reject option when the agent publishes one', async () => {
        const { respond, backend } = createHandler([
            { optionId: 'opt-allow-once', kind: 'allow_once', name: 'Allow' },
            { optionId: 'opt-reject-once', kind: 'reject_once', name: 'Reject' }
        ]);

        await respond({ id: 'acp-request-1', approved: false, decision: 'denied' });

        expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-session-1',
            expect.anything(),
            { outcome: 'selected', optionId: 'opt-reject-once' }
        );
    });
});

describe('AcpPermissionHandler cancelAll', () => {
    it('cancels only the requests it registered', async () => {
        let state: AgentState = { requests: {}, completedRequests: {} };
        let onPermissionRequest: ((request: PermissionRequest) => void) | null = null;

        const client = {
            rpcHandlerManager: { registerHandler: vi.fn() },
            updateAgentState(handler: (current: AgentState) => AgentState) {
                state = handler(state);
            }
        };

        const backend = {
            onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => {
                onPermissionRequest = handler;
            }),
            respondToPermission: vi.fn(async () => {})
        } as unknown as AgentBackend;

        const handler = new AcpPermissionHandler(
            client as never,
            backend,
            () => 'default'
        );

        onPermissionRequest!({
            id: 'acp-request-1',
            sessionId: 'acp-session-1',
            toolCallId: 'call-1',
            title: 'Bash',
            options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }]
        });

        // Another subsystem publishes its own request into the same map: the
        // session's request map is shared, and this request is not turn-scoped.
        client.updateAgentState((current) => ({
            ...current,
            requests: {
                ...current.requests,
                'question-1': { tool: 'ask_user_question', arguments: {}, createdAt: 1 }
            }
        }));

        await handler.cancelAll('Prompt finished');

        expect(state.requests?.['acp-request-1']).toBeUndefined();
        expect(state.completedRequests?.['acp-request-1']).toMatchObject({
            status: 'canceled',
            reason: 'Prompt finished'
        });
        expect(state.requests?.['question-1']).toBeDefined();
        expect(state.completedRequests?.['question-1']).toBeUndefined();
    });
});

function setup(mode: PermissionMode, options?: ConstructorParameters<typeof AcpPermissionHandler>[3]) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => { onRequest = handler }),
        respondToPermission: vi.fn(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, request: (request: PermissionRequest) => onRequest!(request) }
}

function setupWithHandler(mode: PermissionMode, options?: ConstructorParameters<typeof AcpPermissionHandler>[3]) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((h: (request: PermissionRequest) => void) => { onRequest = h }),
        respondToPermission: vi.fn(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    const handler = new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, handler, request: (request: PermissionRequest) => onRequest!(request) }
}

const commandRequest: PermissionRequest = {
    id: 'perm-1',
    sessionId: 'acp-1',
    toolCallId: 'call_1',
    // agy titles a run_command request with the command line itself.
    title: 'grep -n think notes.md',
    kind: 'execute',
    rawInput: { CommandLine: 'grep -n think notes.md' },
    options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ]
}

describe('AcpPermissionHandler auto-approval rules', () => {
    it('auto-approves a tool name hint by default', async () => {
        const { backend, request } = setup('default')

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    it('asks the user when the agent disables the name and id hints', () => {
        const { backend, client, request } = setup('default', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toMatchObject({
            tool: 'grep -n think notes.md',
            toolCallId: 'call_1'
        })
    })

    it('still approves everything in an always-approve mode without hints', async () => {
        const { backend, request } = setup('always-proceed', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    const offersAlways: PermissionRequest = {
        ...commandRequest,
        options: [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
    }

    it('grants an always-approve request for the session by default', async () => {
        const { backend, request } = setup('always-proceed')

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'always' }
        ))
    })

    it('answers automatic approvals once when the agent asks for it', async () => {
        const { backend, request } = setup('always-proceed', { autoApproveOnce: true })

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'once' }
        ))
    })

    it('reports how long a request waited for the user, and only those', async () => {
        const waits: string[] = []
        const { request, handler } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            onUserWait: () => {
                waits.push('start')
                return () => waits.push('end')
            }
        })

        request(commandRequest)
        await handler.cancelAll('Prompt finished')
        await handler.cancelAll('Prompt finished')

        expect(waits).toEqual(['start', 'end'])

        const auto = setupWithHandler('always-proceed', { onUserWait: () => { throw new Error('not a user wait') } })
        auto.request(commandRequest)
    })

    it('never auto-answers a request the agent marks as needing the user', () => {
        const { backend, client, request } = setup('always-proceed', { requiresUser: () => true })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toBeDefined()
    })

    it('evaluates resolveAutoApproval below requiresUser and falls back to autoApprovalRules when null', async () => {
        const { backend, request } = setup('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            resolveAutoApproval: (req) => req.id === 'perm-allow' ? 'approved' : null
        })

        request({ ...commandRequest, id: 'perm-allow' })
        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            expect.objectContaining({ id: 'perm-allow' }),
            { outcome: 'selected', optionId: 'allow' }
        ))

        backend.respondToPermission.mockClear()
        request({ ...commandRequest, id: 'perm-ask' })
        expect(backend.respondToPermission).not.toHaveBeenCalled()

        const gated = setup('request-review', {
            requiresUser: () => true,
            resolveAutoApproval: () => 'approved'
        })
        gated.request(commandRequest)
        expect(gated.backend.respondToPermission).not.toHaveBeenCalled()
    })
})

describe('AcpPermissionHandler questions for the user', () => {
    const questionInput = { questions: [{ question: 'RED or BLUE?', header: null, options: [{ label: 'RED', description: null }], multiSelect: false }] }

    function answerQuestion(client: ReturnType<typeof setupWithHandler>['client'], response: Record<string, unknown>) {
        const register = client.rpcHandlerManager.registerHandler.mock.calls[0]!
        const permissionRpc = register[1] as (payload: unknown) => Promise<void>
        return permissionRpc(response)
    }

    it.each(['request-review', 'always-proceed', 'yolo', 'bypassPermissions'] as const)(
        'waits for the user in %s and returns their answers',
        async (mode) => {
            const waits: string[] = []
            const { client, handler, backend } = setupWithHandler(mode, {
                onUserWait: () => {
                    waits.push('start')
                    return () => waits.push('end')
                }
            })
            const answer = handler.askUser('call_q', 'AskUserQuestion', questionInput)
            expect(handler.hasPendingRequests()).toBe(true)
            const update = client.updateAgentState.mock.calls.at(-1)![0] as (state: object) => { requests: Record<string, { tool: string }> }
            expect(update({}).requests['call_q']).toMatchObject({ tool: 'AskUserQuestion', arguments: questionInput })

            await answerQuestion(client, { id: 'call_q', approved: true, answers: { '0': ['RED'] } })

            await expect(answer).resolves.toEqual({ decision: 'approved', answers: { '0': ['RED'] } })
            expect(handler.hasPendingRequests()).toBe(false)
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            expect(waits).toEqual(['start', 'end'])
        }
    )

    it('reports a declined question, and cancels an open one when everything is cancelled', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const declined = handler.askUser('call_a', 'AskUserQuestion', questionInput)
        await answerQuestion(client, { id: 'call_a', approved: false, decision: 'denied' })
        await expect(declined).resolves.toEqual({ decision: 'denied' })

        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        await handler.cancelAll('User aborted')
        await expect(open).resolves.toEqual({ decision: 'abort' })
        expect(handler.hasPendingRequests()).toBe(false)
    })

    it('cancels an open question even when replying to a permission request fails', async () => {
        const { backend, handler, request } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] }
        })
        request(commandRequest)
        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        backend.respondToPermission.mockRejectedValueOnce(new Error('agy is gone'))

        await expect(handler.cancelAll('Antigravity stopped')).rejects.toThrow('agy is gone')
        await expect(open).resolves.toEqual({ decision: 'abort' })
    })
})
