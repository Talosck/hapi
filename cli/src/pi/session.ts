import type { ApiClient, ApiSessionClient } from '@/lib';
import { SESSION_KEEP_ALIVE_INTERVAL_MS } from '@/api/keepAlive';
import type { Metadata } from '@/api/types';
import type { PiCommandSummary, PiInputDisposition, PiPromptDispatch, PiThinkingLevel } from './types';
import type { PiModelSummary } from '@hapi/protocol/apiTypes';
import type { PiRpcResolver } from './loop';
import { logger } from '@/ui/logger';

    /**
     * Cap on the shell output streamed to the web while a command runs.
     *
     * Pi streams every chunk of a command's output without a limit (only the
     * final result is capped), so without this a chatty command would push an
     * unbounded amount of output through the hub. The live preview stops at
     * the cap; the final card still carries Pi's own truncated output.
     */
    const PI_BASH_STREAM_LIMIT_CHARS = 32 * 1024;
    /** How much new output has to arrive before the preview is refreshed. */
    const PI_BASH_PREVIEW_STEP_CHARS = 4 * 1024;

/**
 * The parts of `get_state` which must move atomically with a native session
 * identity transition. `undefined` means the Pi version did not report that
 * field, so an already-confirmed value must remain intact.
 */
export type PiNativeRuntimeState = {
    model?: string | null;
    provider?: string | null;
    thinkingLevel?: PiThinkingLevel | null;
    steeringMode?: 'all' | 'one-at-a-time';
    isStreaming?: boolean;
    /**
     * What the active model accepts, as reported by Pi
     * (`["text"]` or `["text","image"]`).
     *
     * Pi silently replaces an image with a text placeholder when the model
     * cannot read it, so HAPI has to know before it promises the user that
     * the attachment was sent.
     */
    modelInput?: string[];
};

/**
 * The messages Pi dropped when its queue was cleared, mapped back to the HAPI
 * rows that sent them.
 */
export type PiDroppedSteers = {
    /** The dropped messages, in Pi's order. */
    entries: Array<{ text: string; localId?: string }>;
    /** How many of them HAPI cannot attribute to a row it sent. */
    unattributed: number;
};

/**
 * Pi session state and hub communication wrapper.
 *
 * Unlike other agents that extend AgentSessionBase (which requires MessageQueue2),
 * Pi sends messages directly via PiTransport RPC — no queue needed.
 * This class manages Pi-specific runtime state and hub keepAlive.
 */
export class PiSession {
    readonly api: ApiClient;
    readonly client: ApiSessionClient;
    readonly path: string;
    readonly logPath: string;
    readonly startedBy: 'runner' | 'terminal';
    // Mutable mode — updated by setMode() when the hub switches control
    // (local ↔ remote). keepAlive reads this so the reported mode does not
    // revert to the constructor-time startingMode every 2s tick.
    mode: 'local' | 'remote';

    // Config state — synced to hub via keepAlive.
    // `undefined` means "not yet known" and is OMITTED from keepAlive so the hub
    // does not clear a persisted value; `null` is an explicit clear. A value is
    // only assigned once Pi confirms it (get_state / successful set_model /
    // successful set_thinking_level).
    currentModel: string | null | undefined;
    currentThinkingLevel: PiThinkingLevel | null | undefined;
    // Pi's set_model requires provider + modelId; learned from get_state
    currentProvider: string | null = null;
    // Startup model from opts.model — prevents get_state from overwriting it
    // with Pi's default. Applied once when get_available_models returns.
    readonly initialModel: string | null;
    /**
     * Settles once the startup model attempt has finished (applied, rejected,
     * or absent). Startup effort waits on it so set_thinking_level never races
     * ahead of set_model — a level the default model rejects would otherwise
     * be lost before the requested model is confirmed.
     */
    readonly startupModelSettled: Promise<void>;
    resolveStartupModelSettled: (() => void) | null = null;
    // A runner/native resume must prove that Pi loaded this exact session with
    // a non-empty get_state sessionId. Missing or contradictory IDs fail closed.
    expectedNativeSessionId: string | null;
    currentNativeSessionFile: string | null = null;

    // Streaming state. A generation identifies one concrete Pi turn, rather
    // than merely the transient boolean reported by get_state/lifecycle events.
    // Native steers capture it at arrival and must not cross into a later turn.
    private _piIsStreaming = false;
    private streamingGeneration = 0;
    private promptInFlight = false;
    /** HAPI is working on something Pi is not streaming for (a shell command). */
    private busy = false;
    currentSteeringMode: 'all' | 'one-at-a-time' = 'all';
    /** What the active model accepts, as reported by Pi's get_state. */
    private currentModelInput: string[] | undefined;

    // Cached data from Pi
    cachedPiModels: PiModelSummary[] = [];
    cachedPiCommands: PiCommandSummary[] = [];

    /**
     * Ledger of steering messages HAPI handed to Pi, in send order.
     *
     * Pi keeps accepted steers in its own queue until the agent delivers them
     * as a user message. When a turn is aborted, Pi drops the turn but keeps
     * the queued steers, so they would be replayed into the next turn. The
     * ledger lets HAPI map the texts Pi reports back to the HAPI rows that
     * produced them.
     *
     * Only the serialized steer dispatcher writes this ledger, so its order is
     * the order Pi received the messages in — which is what makes the
     * positional match in {@link resolveDroppedSteers} sound.
     */
    private readonly sentSteers: Array<{ text: string; localId?: string }> = [];
    private static readonly MAX_TRACKED_STEERS = 200;

    /** Record a steering message Pi accepted into its queue. */
    recordSentSteer(text: string, localId?: string): void {
        this.sentSteers.push(localId ? { text, localId } : { text });
        while (this.sentSteers.length > PiSession.MAX_TRACKED_STEERS) {
            this.sentSteers.shift();
        }
    }

    /**
     * Hand out the tracked steers and forget them.
     *
     * Used when Pi cleared its queue but did not report what it dropped: the
     * messages are gone either way, so their history registrations have to be
     * withdrawn — the caller cannot tell which ones they were.
     */
    takeSentSteers(): Array<{ text: string; localId?: string }> {
        return this.sentSteers.splice(0, this.sentSteers.length);
    }

    /**
     * Resolve the messages Pi dropped back to the HAPI rows that sent them.
     *
     * Matching is by **position**, not by text: Pi expands prompt templates
     * and skill commands before it queues a message, so the text it reports
     * back is not the text HAPI sent. Pi delivers steers in FIFO order, so
     * the ones it still holds are the most recent ones HAPI sent — Pi's
     * queue is a suffix of this ledger, and `clear_queue` drops all of it.
     *
     * The reported text is the one HAPI sent: the user has to recognize their
     * own message, not the skill block Pi expanded it into.
     */
    resolveDroppedSteers(texts: string[]): PiDroppedSteers {
        const count = texts.length;
        const take = Math.min(count, this.sentSteers.length);
        const entries = this.sentSteers.splice(this.sentSteers.length - take, take);
        // Pi holds the newest messages HAPI sent, so the ledger entries line
        // up with the *last* messages of the report. Anything before them is a
        // message HAPI never sent — a Pi extension queued it — and cannot be
        // attributed to a row.
        const offset = count - take;
        const dropped: Array<{ text: string; localId?: string }> = [];
        for (let index = 0; index < count; index++) {
            const entry = index < offset ? undefined : entries[index - offset];
            dropped.push(entry
                ? { text: entry.text, localId: entry.localId }
                : { text: texts[index]! });
        }
        return { entries: dropped, unattributed: offset };
    }

    /**
     * The shell commands Pi is currently running, keyed by the RPC id Pi
     * repeats in its `bash_execution_update` events.
     *
     * The streamed chunks only carry the id, so the command text has to be
     * remembered here to render the output as a Bash card in the web.
     */
    private readonly runningBashCommands = new Map<string, string>();
    /** Streamed output seen so far, per bash command. */
    private readonly bashStreamText = new Map<string, string>();
    /** How much of the streamed output was already sent as a preview. */
    private readonly bashStreamSent = new Map<string, number>();
    /** Commands whose live preview hit the cap. */
    private readonly bashStreamTruncated = new Set<string>();

    registerBashCommand(rpcId: string, command: string): void {
        this.runningBashCommands.set(rpcId, command);
    }

    getBashCommand(rpcId: string): string | undefined {
        return this.runningBashCommands.get(rpcId);
    }

    /**
     * Record a streamed chunk of a shell command.
     *
     * The web replaces the card body with every progress update, so the
     * preview has to be the whole output seen so far — not just the newest
     * chunk. Sending that on every chunk would be quadratic, so a preview is
     * only produced once enough new output arrived.
     *
     * The accumulated text is bounded: Pi streams a command's whole output
     * without a limit, so an unbounded buffer would let one chatty command
     * exhaust the wrapper's heap. Once the cap is crossed the rest of the
     * output is dropped instead of being kept.
     *
     * Returns the preview to show (null when nothing worth sending yet) and
     * whether this chunk is the first one past the preview cap.
     */
    recordBashStream(rpcId: string, delta: string): { preview: string | null; truncated: boolean } {
        if (this.bashStreamTruncated.has(rpcId)) {
            return { preview: null, truncated: false };
        }
        const previous = this.bashStreamText.get(rpcId) ?? '';
        const room = PI_BASH_STREAM_LIMIT_CHARS - previous.length;
        if (room <= 0) {
            return this.markBashStreamTruncated(rpcId, null);
        }
        const text = previous + (delta.length > room ? delta.slice(0, room) : delta);
        this.bashStreamText.set(rpcId, text);
        if (previous.length + delta.length > PI_BASH_STREAM_LIMIT_CHARS) {
            // The capped text is the last preview the user gets, so it goes
            // out before the buffer is released — otherwise a single huge
            // chunk would leave the card empty for the whole command.
            return this.markBashStreamTruncated(rpcId, text);
        }

        const sent = this.bashStreamSent.get(rpcId) ?? 0;
        if (text.length - sent < PI_BASH_PREVIEW_STEP_CHARS) {
            return { preview: null, truncated: false };
        }
        this.bashStreamSent.set(rpcId, text.length);
        return { preview: text, truncated: false };
    }

    /** Stop the live preview and release the buffered output of a command. */
    private markBashStreamTruncated(rpcId: string, finalPreview: string | null): { preview: string | null; truncated: boolean } {
        const first = !this.bashStreamTruncated.has(rpcId);
        this.bashStreamTruncated.add(rpcId);
        this.bashStreamText.delete(rpcId);
        this.bashStreamSent.delete(rpcId);
        return { preview: first ? finalPreview : null, truncated: first };
    }

    unregisterBashCommand(rpcId: string): void {
        this.runningBashCommands.delete(rpcId);
        this.bashStreamText.delete(rpcId);
        this.bashStreamSent.delete(rpcId);
        this.bashStreamTruncated.delete(rpcId);
    }

    /** The id of the shell command Pi is running, if any. */
    get activeBashRpcId(): string | undefined {
        for (const id of this.runningBashCommands.keys()) return id;
        return undefined;
    }

    /**
     * The prompt Pi is about to be asked about.
     *
     * Pi answers a prompt with the disposition of the accepted input, but the
     * answer arrives after the message was already handed over, so the text has
     * to be remembered until the disposition shows up.
     */
    private pendingPromptDispatch: PiPromptDispatch | null = null;

    /** Remember the prompt that Pi is about to be asked about. */
    recordPromptDispatch(dispatch: PiPromptDispatch): void {
        this.pendingPromptDispatch = dispatch;
    }

    /**
     * Take the pending prompt dispatch and apply Pi's disposition.
     *
     * - `handled`: a Pi extension consumed the message. Pi creates no native
     *   user entry for it, so the caller has to withdraw the history
     *   registration.
     *
     * A `queued` prompt is deliberately **not** written to the steer ledger.
     * Pi only parks a prompt when the caller asks for a streaming behavior,
     * and HAPI never does — Pi rejects such a prompt instead. The ledger is
     * written by the serialized steer dispatcher alone so that its order
     * matches Pi's queue; a prompt queued behind a steer would break the
     * positional mapping that {@link resolveDroppedSteers} relies on.
     */
    consumePromptDispatch(disposition: PiInputDisposition | undefined): PiPromptDispatch | null {
        const pending = this.pendingPromptDispatch;
        this.pendingPromptDispatch = null;
        if (!pending) return null;
        if (disposition === 'queued') {
            logger.debug('[pi] Pi reported a queued prompt — unexpected, HAPI never requests a streaming behavior');
        }
        return pending;
    }

    // RPC resolver — initialized by wireTransportEvents, session-scoped
    rpcResolver: PiRpcResolver | null = null;

    // Startup ready gate (issue #1143). Pi's socket goes `active` (spawn success)
    // before `pi --mode rpc` returns its initial `get_state`, so a prompt sent
    // in that window reaches Pi before its session is initialized and wedges
    // (agent_start, then silence). Outbound sends that assume a live Pi session
    // are queued via runWhenReady() and drained FIFO once markReady() fires (on
    // the first get_state response).
    private piReady = false;
    private readyCancelled = false;
    private nativeReadyAnnounced = false;
    private nativeReadyPreparation: (() => Promise<void>) | null = null;
    private nativeReadyPreparationStarted = false;
    private historyTransaction: symbol | null = null;
    // All commands that mutate the native Pi runtime (history clone/fork/switch,
    // model/thinking changes, and abort) share one FIFO lock. A history action
    // closes its prompt gate before waiting on this tail, which prevents a later
    // runtime mutation from slipping between its final source sync and fork.
    private runtimeMutationTail: Promise<void> = Promise.resolve();
    // Buffered sends carry their localId so a cancel-queued-message that arrives
    // while a prompt is still held (before drain) can drop it instead of firing
    // a cancelled prompt on markReady (issue #1143 review — MAJOR).
    private readyQueue: Array<{ localId?: string; fn: () => void }> = [];
    private historyDeferredQueue: Array<{ localId?: string; fn: () => void }> = [];

    private keepAliveInterval: NodeJS.Timeout | null = null;

    constructor(opts: {
        api: ApiClient;
        client: ApiSessionClient;
        path: string;
        logPath: string;
        startedBy: 'runner' | 'terminal';
        startingMode: 'local' | 'remote';
        model?: string | null;
        expectedNativeSessionId?: string;
    }) {
        this.api = opts.api;
        this.client = opts.client;
        this.path = opts.path;
        this.logPath = opts.logPath;
        this.startedBy = opts.startedBy;
        this.mode = opts.startingMode;
        // currentModel/currentThinkingLevel start undefined ("not yet known")
        // and are set only from Pi's confirmed state (get_state) or a successful
        // set_model/set_thinking_level. Seeding from opts.model/opts.effort here
        // would leak unconfirmed values via the first keepAlive; they are captured
        // as initialModel/startupThinkingLevel and applied once Pi accepts them.
        // undefined is distinct from null (explicit clear): keepAlive omits
        // undefined fields so the hub does not wipe a persisted model/effort on
        // resume before Pi reports its real state.
        this.currentModel = undefined;
        this.initialModel = opts.model?.trim() || null;
        this.startupModelSettled = new Promise<void>((resolve) => {
            this.resolveStartupModelSettled = resolve;
        });
        // No requested startup model → nothing to serialize; release waiters
        // immediately so the effort path keeps its current timing.
        if (!this.initialModel) {
            this.resolveStartupModelSettled?.();
        }
        this.expectedNativeSessionId = opts.expectedNativeSessionId?.trim() || null;
        this.currentThinkingLevel = undefined;
    }

    /** True once Pi RPC startup has completed and buffered sends have drained. */
    get isReady(): boolean {
        return this.piReady;
    }

    /** True only after Pi itself has completed a successful get_state. */
    get isNativeReady(): boolean {
        return this.nativeReadyAnnounced;
    }

    /**
     * Establish a stable native baseline before buffered prompts are released.
     * Pi's history cursor must be read before the first web prompt is allowed
     * to append, otherwise an old duplicate user message could be paired with
     * a new HAPI localId.
     */
    setNativeReadyPreparation(fn: () => Promise<void>): void {
        this.nativeReadyPreparation = fn;
    }

    /** Prevent any late startup/history completion from draining outbound work. */
    cancelReadyGate(): void {
        this.readyCancelled = true;
        this.readyQueue = [];
        this.historyDeferredQueue = [];
    }

    get isHistoryTransactionActive(): boolean {
        return this.historyTransaction !== null;
    }

    /** True from prompt dispatch until rejection, abort, or true settlement. */
    get hasPromptInFlight(): boolean {
        return this.promptInFlight;
    }

    get piIsStreaming(): boolean {
        return this._piIsStreaming;
    }

    set piIsStreaming(value: boolean) {
        // Keep direct state reconciliation (including test adapters) on the
        // same transition invariant as updateThinkingState().
        if (value && !this._piIsStreaming) this.streamingGeneration += 1;
        this._piIsStreaming = value;
    }

    /** Exact identity of the active Pi stream; absent while Pi is idle. */
    get currentStreamingGeneration(): number | null {
        return this._piIsStreaming ? this.streamingGeneration : null;
    }

    setPromptInFlight(value: boolean): void {
        this.promptInFlight = value;
    }

    beginHistoryTransaction(): (options?: { drain?: boolean }) => void {
        if (this.historyTransaction) throw new Error('Conversation history action already in progress');
        const token = Symbol('pi-history-transaction');
        this.historyTransaction = token;
        return (options = {}) => {
            if (this.historyTransaction !== token) return;
            this.historyTransaction = null;
            const deferred = this.historyDeferredQueue;
            this.historyDeferredQueue = [];
            if (options.drain === false) return;
            for (const { fn } of deferred) fn();
        };
    }

    /**
     * Acquire exclusive ownership of the native Pi runtime. Callers which need
     * a transaction spanning multiple RPCs (conversation history) can retain
     * the release callback; single RPC handlers should use runRuntimeMutation.
     */
    async acquireRuntimeMutation(): Promise<() => void> {
        const previous = this.runtimeMutationTail;
        let releaseCurrent!: () => void;
        this.runtimeMutationTail = new Promise<void>((resolve) => {
            releaseCurrent = resolve;
        });
        await previous;

        let released = false;
        return () => {
            if (released) return;
            released = true;
            releaseCurrent();
        };
    }

    /** Serialize one Pi runtime mutation behind any active history operation. */
    async runRuntimeMutation<T>(
        operation: () => Promise<T>,
        options: { poisonOnError?: (error: unknown) => boolean } = {},
    ): Promise<T> {
        const release = await this.acquireRuntimeMutation();
        let releaseLease = true;
        try {
            return await operation();
        } catch (error) {
            if (options.poisonOnError?.(error)) releaseLease = false;
            throw error;
        } finally {
            if (releaseLease) release();
        }
    }

    assertNoHistoryTransaction(operation: string): void {
        if (this.historyTransaction) {
            throw new Error(`Cannot ${operation} while a conversation history action is in progress`);
        }
    }

    /** Queue ordinary outbound work until native source identity is restored. */
    runWhenHistoryIdle(fn: () => void, localId?: string): void {
        if (!this.historyTransaction) {
            fn();
            return;
        }
        this.historyDeferredQueue.push({ fn, localId });
    }

    matchesExpectedNativeSessionId(actualSessionId: string | undefined): boolean {
        if (!this.expectedNativeSessionId) return true;
        return Boolean(actualSessionId) && actualSessionId === this.expectedNativeSessionId;
    }

    /**
     * Commit an in-process native session transition (Pi rewind creates a new
     * branched session file). Future get_state validation must target the new
     * id before its metadata is exposed to the hub.
     */
    commitNativeSessionIdentity(
        identity: { sessionId: string; sessionFile: string },
        metadataUpdater?: (metadata: Metadata) => Metadata,
    ): void {
        this.commitNativeSessionState(identity, {}, metadataUpdater);
    }

    /**
     * Commit a confirmed get_state snapshot after a native session transition.
     * This intentionally updates runtime values before metadata is made visible
     * so the next keepAlive cannot report the old branch configuration.
     */
    commitNativeSessionState(
        identity: { sessionId: string; sessionFile: string },
        runtime: PiNativeRuntimeState,
        metadataUpdater?: (metadata: Metadata) => Metadata,
    ): void {
        const identityChanged = this.expectedNativeSessionId !== identity.sessionId
            || this.currentNativeSessionFile !== identity.sessionFile;
        // A rewind can replace the native branch while both snapshots report
        // streaming=true. Invalidate any steer captured for the old branch
        // even though the boolean never passed through an observable idle edge.
        if (identityChanged && this._piIsStreaming && runtime.isStreaming !== false) {
            this.streamingGeneration += 1;
        }
        this.expectedNativeSessionId = identity.sessionId;
        this.currentNativeSessionFile = identity.sessionFile;
        if (identityChanged) {
            // The new native session has its own (empty) steering queue, so the
            // ledger of steers sent to the old one no longer lines up with
            // what Pi holds. Dropping it keeps the positional match in
            // resolveDroppedSteers() correct.
            this.sentSteers.length = 0;
        }
        this.applyNativeRuntimeState(runtime);
        this.updateMetadata((metadata) => {
            let next = metadataUpdater?.({
                ...metadata,
                piSessionId: identity.sessionId,
            }) ?? {
                ...metadata,
                piSessionId: identity.sessionId,
            };
            // A get_state model/provider pair is the authoritative provider-
            // qualified selection for the newly active native branch. Preserve
            // existing metadata only when an older Pi omitted both fields.
            if (runtime.model !== undefined || runtime.provider !== undefined) {
                next = { ...next };
                delete next.piSelectedModel;
                if (this.currentModel && this.currentProvider) {
                    next.piSelectedModel = {
                        provider: this.currentProvider,
                        modelId: this.currentModel,
                    };
                }
            }
            return next;
        });
    }

    /** Apply a confirmed state snapshot without changing native identity metadata. */
    applyNativeRuntimeState(runtime: PiNativeRuntimeState): void {
        if (runtime.model !== undefined) {
            if (runtime.provider === undefined && runtime.model !== this.currentModel) {
                if (runtime.model === null) {
                    this.currentProvider = null;
                } else {
                    const matchingProviders = new Set(
                        this.cachedPiModels
                            .filter((model) => model.modelId === runtime.model)
                            .map((model) => model.provider),
                    );
                    // Never combine a newly reported model id with the previous
                    // branch's provider. Infer only from an unambiguous catalog.
                    this.currentProvider = matchingProviders.size === 1
                        ? matchingProviders.values().next().value ?? null
                        : null;
                }
            }
            this.currentModel = runtime.model;
        }
        if (runtime.provider !== undefined) this.currentProvider = runtime.provider;
        if (runtime.thinkingLevel !== undefined) this.currentThinkingLevel = runtime.thinkingLevel;
        if (runtime.steeringMode !== undefined) this.currentSteeringMode = runtime.steeringMode;
        if (runtime.modelInput !== undefined) this.currentModelInput = runtime.modelInput;
        if (runtime.isStreaming !== undefined) this.piIsStreaming = runtime.isStreaming;
        this.pushKeepAlive();
    }

    /**
     * True when the active model reads images.
     *
     * undefined means Pi did not report the model's input capabilities, so the
     * caller must not claim the model cannot read images.
     */
    get currentModelSupportsImages(): boolean | undefined {
        if (!this.currentModelInput) return undefined;
        return this.currentModelInput.includes('image');
    }

    /** Record what the active model accepts, as reported by Pi. */
    setCurrentModelInput(input: string[]): void {
        this.currentModelInput = input;
    }

    /** Wait for queued metadata writes before exposing a native history result. */
    async flushMetadata(timeoutMs: number = 5_000): Promise<boolean> {
        const flush = (this.client as Partial<ApiSessionClient>).flushMetadata
        return flush ? await flush.call(this.client, timeoutMs) : true
    }

    /**
     * Run `fn` now if Pi startup is ready, else buffer it FIFO until markReady().
     * Used to gate outbound prompt/steer sends so they never reach Pi before its
     * session is initialized (issue #1143). Pass the message `localId` so a
     * cancel-queued-message can drop it while still buffered.
     */
    runWhenReady(fn: () => void, localId?: string): void {
        if (this.readyCancelled) return;
        if (this.piReady) {
            fn();
            return;
        }
        this.readyQueue.push({ localId, fn });
    }

    /**
     * Drop a still-buffered send by localId (cancel-queued-message contract).
     * Returns true if it was buffered and removed (so the hub un-queues the row),
     * false if it was already drained/sent to Pi or never buffered (best-effort,
     * mirrors the other agents' queue.cancelByLocalId semantics).
     */
    cancelBufferedMessage(localId: string): boolean {
        const idx = this.readyQueue.findIndex((item) => item.localId === localId);
        if (idx !== -1) {
            this.readyQueue.splice(idx, 1);
            return true;
        }
        const deferredIdx = this.historyDeferredQueue.findIndex((item) => item.localId === localId);
        if (deferredIdx === -1) return false;
        this.historyDeferredQueue.splice(deferredIdx, 1);
        return true;
    }

    /**
     * Release buffered sends. This intentionally does not notify the hub: the
     * startup fallback may use it to avoid losing prompts, but is not proof that
     * Pi loaded a requested native session.
     */
    markReady(): boolean {
        if (this.piReady || this.readyCancelled) return false;
        this.piReady = true;
        const queued = this.readyQueue;
        this.readyQueue = [];
        for (const { fn } of queued) fn();
        return true;
    }

    /**
     * The first successful Pi get_state is the authoritative native-ready
     * point. Unlike markReady(), this tells the hub that a native resume can be
     * considered successful.
     */
    markNativeReady(): void {
        if (this.readyCancelled || this.nativeReadyAnnounced || this.nativeReadyPreparationStarted) return;
        // The hub uses session-ready as the validated native identity fence.
        // It must precede piSessionId metadata publication, while prompt drain
        // may wait for the append-log baseline below.
        this.nativeReadyAnnounced = true;
        this.client.emitSessionReady();
        if (this.nativeReadyPreparation) {
            this.nativeReadyPreparationStarted = true;
            void this.nativeReadyPreparation()
                // The history feature is optional. A failed baseline must not
                // wedge a normal Pi session; it simply remains unpublished.
                .catch(() => {})
                .finally(() => this.finishNativeReady());
            return;
        }
        this.finishNativeReady();
    }

    private finishNativeReady(): void {
        this.markReady();
    }

    startKeepAlive(): void {
        this.pushKeepAlive();
        this.keepAliveInterval = setInterval(() => this.pushKeepAlive(), SESSION_KEEP_ALIVE_INTERVAL_MS);
    }

    stopKeepAlive(): void {
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
        }
    }

    private getKeepAliveRuntime(): Parameters<ApiSessionClient['keepAlive']>[2] {
        const runtime: NonNullable<Parameters<ApiSessionClient['keepAlive']>[2]> = {};
        if (this.currentModel !== undefined) runtime.model = this.currentModel;
        if (this.currentThinkingLevel !== undefined) runtime.effort = this.currentThinkingLevel;
        return Object.keys(runtime).length > 0 ? runtime : undefined;
    }

    pushKeepAlive(): void {
        this.client.keepAlive(this.piIsStreaming || this.busy, this.mode, this.getKeepAliveRuntime());
    }

    updateThinkingState(thinking: boolean): void {
        this.piIsStreaming = thinking;
        this.client.keepAlive(thinking, this.mode, this.getKeepAliveRuntime());
    }

    /**
     * Report the session as busy without claiming Pi is streaming.
     *
     * A shell command HAPI runs through Pi's `bash` RPC is work in progress,
     * but Pi is not in an agent turn. The streaming flag drives the steer and
     * abort logic, so it must not be raised for a command — the web gets its
     * "still working" signal from the keepAlive instead.
     */
    setBusy(busy: boolean): void {
        if (this.busy === busy) return;
        this.busy = busy;
        this.pushKeepAlive();
    }

    setMode(mode: 'local' | 'remote'): void {
        this.mode = mode;
        this.pushKeepAlive();
    }

    updateMetadata(updater: (meta: Metadata) => Metadata): void {
        this.client.updateMetadata(updater);
    }

    sendAgentMessage(message: unknown): void {
        this.client.sendAgentMessage(message);
    }

    emitMessagesConsumed(localIds: string[], options?: { clearQueuedThinkingGrace?: boolean }): void {
        this.client.emitMessagesConsumed(localIds, options);
    }

    sendSessionEvent(event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void {
        this.client.sendSessionEvent(event);
    }
}
