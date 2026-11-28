export const DEFAULT_RPC_TIMEOUT_MS = 30_000

/** expiresAt uses the Runner/target machine's monotonic milliseconds, not wall time. */
export type SessionStopPreparationLease = { id: string; expiresAt: number }

export const RPC_METHODS = {
    Permission: 'permission',
    Abort: 'abort',
    Switch: 'switch',
    SetSessionConfig: 'set-session-config',
    KillSession: 'killSession',
    HandoffLocal: 'handoff-local',
    SpawnHappySession: 'spawn-happy-session',
    StopSession: 'stop-session',
    StopRunner: 'stop-runner',
    ListMachineDirectory: 'list-directory',
    PathExists: 'path-exists',
    AgentAvailability: 'agent-availability',
    AgentQuotas: 'agent-quotas',
    CursorChatStoreStatus: 'cursor-chat-store-status',
    GitStatus: 'git-status',
    GitDiffNumstat: 'git-diff-numstat',
    GitDiffFile: 'git-diff-file',
    ReadFile: 'readFile',
    ReadGeneratedImage: 'readGeneratedImage',
    WriteFile: 'writeFile',
    ListDirectory: 'listDirectory',
    StatFiles: 'statFiles',
    GetDirectoryTree: 'getDirectoryTree',
    UploadFile: 'uploadFile',
    UploadInit: 'uploadInit',
    UploadChunk: 'uploadChunk',
    UploadFinalize: 'uploadFinalize',
    UploadAbort: 'uploadAbort',
    DeleteUpload: 'deleteUpload',
    /** Open a chunked upload of a file into the session working directory. */
    StartWorkspaceUpload: 'startWorkspaceUpload',
    /** Append one chunk to an open workspace upload. */
    AppendWorkspaceUpload: 'appendWorkspaceUpload',
    /** Close an open workspace upload and move the file into place. */
    FinishWorkspaceUpload: 'finishWorkspaceUpload',
    /** Drop an open workspace upload and its temporary file. */
    AbortWorkspaceUpload: 'abortWorkspaceUpload',
    /** Delete a file or directory from the session working directory. */
    DeleteWorkspaceFile: 'deleteWorkspaceFile',
    WorkspaceReadFile: 'workspace-read-file',
    WorkspaceListDirectory: 'workspace-list-directory',
    WorkspaceStatFiles: 'workspace-stat-files',
    WorkspaceGitStatus: 'workspace-git-status',
    WorkspaceGitDiffNumstat: 'workspace-git-diff-numstat',
    WorkspaceGitDiffFile: 'workspace-git-diff-file',
    WorkspaceRipgrep: 'workspace-ripgrep',
    Ripgrep: 'ripgrep',
    Difftastic: 'difftastic',
    Bash: 'bash',
    ListSlashCommands: 'listSlashCommands',
    ListSkills: 'listSkills',
    ListCodexModels: 'listCodexModels',
    ListPiModelsForMachine: 'listPiModelsForMachine',
    ListCodexSessions: 'listCodexSessions',
    ListLocalSessions: 'listLocalSessions',
    /** Cursor-only: ACP verify + legacy→ACP transplant before creating a HAPI row. */
    PrepareCursorImport: 'prepareCursorImport',
    ArchiveCodexSession: 'archiveCodexSession',
    ListCursorModels: 'listCursorModels',
    ListPiModels: 'listPiModels',
    ListPiSessions: 'listPiSessions',
    ListOpencodeModels: 'listOpencodeModels',
    ListOpencodeModelVariants: 'listOpencodeModelVariants',
    ListOpencodeSessions: 'listOpencodeSessions',
    ListOpencodeModelsForCwd: 'listOpencodeModelsForCwd',
    ListGrokModelsForCwd: 'listGrokModelsForCwd',
    ListGrokModels: 'listGrokModels',
    ListGrokReasoningEffortOptions: 'listGrokReasoningEffortOptions',
    ListCopilotModelsForCwd: 'listCopilotModelsForCwd',
    ListCopilotModels: 'listCopilotModels',
    ListCopilotReasoningEffortOptions: 'listCopilotReasoningEffortOptions',
    ListKimiReasoningEffortOptions: 'listKimiReasoningEffortOptions',
    ListKimiModelsForCwd: 'listKimiModelsForCwd',
    ListKimiModels: 'listKimiModels',
    ListMcodeModelsForCwd: 'listMcodeModelsForCwd',
    ListMcodeModels: 'listMcodeModels',
    /** List the apps connected to the machine's MiniMax Code installation. */
    ListMcodeApps: 'listMcodeApps',
    /**
     * Read the usage window of a MiniMax account.
     *
     * Its own method: the window belongs to the account, not to the catalog
     * of connected apps, so a client that wants the usage does not have to
     * wait for a probe of the apps - and a failed probe does not take the
     * usage with it.
     *
     * The request names the credential the window is read with: the account
     * of the MiniMax Code install, or the account of the Pi install. A Pi
     * session reads its own account, so it needs nothing of MiniMax Code.
     */
    ListMinimaxQuota: 'listMinimaxQuota',
    /** Create MiniMax Code's autonomous goal for the session. */
    McodeCreateGoal: 'mcode-create-goal',
    /** Patch the goal's objective, status or token budget. */
    McodePatchGoal: 'mcode-patch-goal',
    /** Clear the session's goal. */
    McodeClearGoal: 'mcode-clear-goal',
    /** Stop MiniMax Code's delegated sessions (subagents). */
    McodeStopDelegation: 'mcode-stop-delegation',
    ListDshModels: 'listDshModels',
    ListDshModelsForMachine: 'listDshModelsForMachine',
    ListOpencodeReasoningEffortOptions: 'listOpencodeReasoningEffortOptions',
    ListAgyModels: 'listAgyModels',
    ListClaudeModels: 'listClaudeModels',
    /** Deliver one queued message into the active Pi turn (native steer). */
    SteerQueuedMessage: 'steer-queued-message',
    ForkConversation: 'fork-conversation',
    PreviewForkBoundary: 'preview-fork-boundary',
    ForkArchivedCodex: 'fork-archived-codex',
    RewindConversation: 'rewind-conversation',
    UsageQueryGetSettings: 'usage-query-get-settings',
    UsageQuerySaveSettings: 'usage-query-save-settings',
    UsageQueryTest: 'usage-query-test',
    UsageQuery: 'usage-query',
    ClearConversation: 'clear-conversation',
    ImplementCodexPlan: 'implement-codex-plan',
    BridgeModelError: 'bridge-model-error'
} as const

export const RPC_TARGET_MISSING_ERROR_CODE = 'rpc_target_missing' as const

/** Select the exact machine/PID; the handler still validates the OS start marker. */
export function getSessionStopPreparationMethod(machineId: string, pid: number): string {
    return `${RPC_METHODS.KillSession}/process/${encodeURIComponent(machineId)}/${pid}`
}

/**
 * Thrown by a permission handler's handleMissingPendingResponse when a
 * Permission RPC response arrives for a request the CLI no longer has
 * pending (already answered, or canceled on the agent side). Shared so the
 * hub can match on the specific message rather than treating any error on
 * this RPC method as "not found" — see RpcGateway.approvePermission/
 * denyPermission.
 */
export const PERMISSION_REQUEST_NOT_FOUND_MESSAGE = 'Permission request not found or already resolved' as const

export type RpcMethod = typeof RPC_METHODS[keyof typeof RPC_METHODS]
