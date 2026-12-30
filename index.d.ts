export type Listener<T = any> = (payload: T) => void;

declare class Emitter {
    on(event: string, listener: Listener): () => void;
    once(event: string, listener: Listener): () => void;
    off(event: string, listener: Listener): void;
}

export type AudioInput = string | ArrayBuffer | ArrayBufferView;

export interface InputField {
    key: string;
    label?: string;
    type?: 'text' | 'number' | 'boolean' | string;
    default?: unknown;
    required?: boolean;
}

export interface WorkflowInfo {
    workflowId: number;
    title: string;
    inputSchema: InputField[];
}

export interface NodeState {
    key: string;
    status: 'running' | 'completed' | 'failed' | 'skipped' | 'paused';
    output?: string;
    error?: string;
}

export interface PendingInput {
    nodeKey: string;
    message: string;
    fields: Array<Record<string, unknown>>;
    type: 'human' | 'files_upload' | string;
    requiredFiles: string[];
}

export interface RunResult {
    runId: number;
    status: 'completed' | 'failed' | 'cancelled' | string;
    outputs: Record<string, string>;
    finalOutput: string;
    error: string | null;
}

export interface TranscriptTurn {
    index: number;
    speaker: 'user' | 'assistant' | string;
    delta: string;
    text: string;
}

export declare const REALTIME_SAMPLE_RATE: 24000;

/** 'pcm16' = 24 kHz PCM16 (default); 'mulaw16k' = 16 kHz mu-law, a third of the data, for slow links. */
export type RealtimeAudioFormat = 'pcm16' | 'mulaw16k';
export declare const REALTIME_AUDIO_FORMATS: RealtimeAudioFormat[];

export declare class RealtimeSession extends Emitter {
    readonly run: WorkflowRun;
    readonly nodeKey: string;
    readonly config: Record<string, unknown>;
    readonly ready: boolean;
    readonly ended: boolean;
    readonly transcript: TranscriptTurn[];
    /** Format agreed with the server for this connection (after `ready`). */
    readonly audioFormat: RealtimeAudioFormat;
    /**
     * Bind this connection to the session. `audioFormat: 'mulaw16k'` asks for compact
     * audio; sendAudio() and 'audio' events stay 24 kHz PCM16 either way.
     */
    start(options?: { audioFormat?: RealtimeAudioFormat }): Promise<RealtimeSession>;
    sendAudio(audio: AudioInput): void;
    commit(): void;
    clear(): void;
    sendText(text: string): void;
    interrupt(playedMs?: number): void;
    end(): void;
}

export declare class WorkflowRun extends Emitter {
    readonly client: EolasWorkflowClient;
    readonly id: number;
    readonly workflowId: number;
    readonly status: string;
    readonly nodes: Record<string, NodeState>;
    readonly outputs: Record<string, string>;
    readonly pendingInput: PendingInput | null;
    readonly realtime: RealtimeSession | null;
    readonly error: string | null;
    readonly done: Promise<RunResult>;
    readonly finalOutput: string;
    resume(nodeKey: string, inputData?: Record<string, unknown>): void;
    respond(inputData?: Record<string, unknown>): void;
    sendSttAudio(nodeKey: string, audio: AudioInput, mimeType?: string): void;
    cancel(): void;
}

export interface ClientOptions {
    url?: string;
    baseUrl?: string;
    publicToken?: string;
    secret?: string;
    getAccessToken?: (publicToken: string) => string | Promise<string>;
    accessToken?: string;
    WebSocket?: typeof WebSocket | (new (url: string) => any);
    reconnect?: boolean;
    reconnectDelayMs?: number;
}

export declare class EolasWorkflowClient extends Emitter {
    constructor(options: ClientOptions);
    readonly info: WorkflowInfo | null;
    readonly connected: boolean;
    readonly runs: Map<number, WorkflowRun>;
    connect(): Promise<WorkflowInfo>;
    close(): void;
    send(message: Record<string, unknown>): void;
    sendBinary(bytes: ArrayBufferView): void;
    run(inputs?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<WorkflowRun>;
    runAndWait(inputs?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<RunResult>;
}

export declare function createAccessToken(publicToken: string, secret: string, options?: { ttlSeconds?: number; now?: number; scope?: 'own' }): Promise<string>;
/** What one visitor's page or app needs to start one run. Send it as JSON. */
export interface VisitorAccess {
    url: string;
    /** Works once. */
    token: string;
    /** Pass these to `client.run()`. The visitor can't read or change them. */
    inputs: { sealed: string };
}
/** Server-side only: it needs the secret. `ttlSeconds` is 300 by default, 3600 at most. */
export declare function visitorAccess(url: string, secret: string, inputs?: Record<string, unknown>, options?: { ttlSeconds?: number }): Promise<VisitorAccess>;
export declare function parseWorkflowUrl(url: string): { baseUrl: string; publicToken: string };
/** Lifetime cap for access tokens, in seconds; the server refuses longer ones. */
export declare const MAX_TOKEN_TTL_SECONDS: 3600;
export declare function triggerWebhook(
    url: string,
    inputs?: Record<string, unknown>,
    options?: { method?: string; fetch?: typeof fetch; headers?: Record<string, string>; signingSecret?: string },
): Promise<{ status: string; runId: number; workflowId: number }>;
/** `X-Eolas-Signature` header value for a webhook with signed requests (Eolas Cloud format). */
export declare function signWebhookBody(signingSecret: string, body: string | ArrayBuffer | ArrayBufferView, options?: { now?: number }): Promise<string>;
export declare function bytesToBase64(bytes: ArrayBuffer | ArrayBufferView): string;
export declare function base64ToBytes(base64: string): Uint8Array;
export declare function floatTo16BitPcm(samples: Float32Array | number[]): Int16Array;
export declare function pcm16ToFloat(bytes: Uint8Array): Float32Array;
/** 24 kHz PCM16 -> 16 kHz mu-law (3 samples -> 2 bytes; a trailing 1-2 samples are dropped). */
export declare function encodeMulaw16k(pcm16At24k: AudioInput | Int16Array): Uint8Array;
/** 16 kHz mu-law -> 24 kHz PCM16 samples. */
export declare function decodeMulaw16k(mulaw: AudioInput): Int16Array;

export default EolasWorkflowClient;
