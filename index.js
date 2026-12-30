/**
 * @eolas.cloud/workflow-sdk — run Eolas Cloud workflows from any JavaScript runtime.
 *
 * Talks to a workflow's external WebSocket endpoint (`/api/wf-external/<token>`)
 * and webhook (`/api/webhook/<token>`). Works in browsers and Node >= 20
 * (global WebSocket on Node >= 22; pass `WebSocket` from the `ws` package otherwise).
 */

const TERMINAL_EVENTS = new Set(['workflow_completed', 'workflow_cancelled']);
const DEFAULT_TOKEN_TTL_SECONDS = 60;
/** This SDK's version, the same as in package.json. */
const VERSION = '1.2.1';
const DEFAULT_VISITOR_TTL_SECONDS = 300;
/** The server refuses tokens that expire more than an hour ahead. */
export const MAX_TOKEN_TTL_SECONDS = 3600;
export const REALTIME_SAMPLE_RATE = 24000;
/**
 * Audio formats for a realtime session's connection (`session.start({ audioFormat })`).
 * 'pcm16': 24 kHz PCM16, the default. 'mulaw16k': 16 kHz G.711 mu-law, a third of
 * the data, for slow links. The SDK converts both ways,
 * so sendAudio() and 'audio' events stay 24 kHz PCM16 either way.
 */
export const REALTIME_AUDIO_FORMATS = ['pcm16', 'mulaw16k'];

/** Minimal event emitter that works in every runtime. */
class Emitter {
    constructor() {
        this._listeners = new Map();
    }

    on(event, listener) {
        if (!this._listeners.has(event)) this._listeners.set(event, new Set());
        this._listeners.get(event).add(listener);
        return () => this.off(event, listener);
    }

    once(event, listener) {
        const off = this.on(event, (...args) => {
            off();
            listener(...args);
        });
        return off;
    }

    off(event, listener) {
        this._listeners.get(event)?.delete(listener);
    }

    emit(event, ...args) {
        const listeners = this._listeners.get(event);
        if (!listeners) return false;
        for (const listener of [...listeners]) {
            try {
                listener(...args);
            } catch (error) {
                if (event !== 'listenerError') this.emit('listenerError', error, event);
            }
        }
        return listeners.size > 0;
    }
}

// ── Encoding helpers ─────────────────────────────────────────────────────────

/** Encode bytes as base64 without relying on Node's Buffer. */
export function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer ?? bytes, bytes.byteOffset ?? 0, bytes.byteLength);
    let binary = '';
    for (let offset = 0; offset < view.length; offset += 0x8000) {
        binary += String.fromCharCode.apply(null, view.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
}

/** Decode base64 into bytes. */
export function base64ToBytes(base64) {
    const binary = atob(base64 || '');
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

/** Convert Float32 samples in [-1, 1] to 16-bit little-endian PCM. */
export function floatTo16BitPcm(samples) {
    const pcm = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index += 1) {
        const sample = Math.max(-1, Math.min(1, samples[index]));
        pcm[index] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return pcm;
}

/** Convert 16-bit little-endian PCM bytes to Float32 samples (for Web Audio playback). */
export function pcm16ToFloat(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = new Float32Array(Math.floor(bytes.byteLength / 2));
    for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true) / 0x8000;
    return samples;
}

// ── mu-law 16 kHz ("mulaw16k") ──────────────────────────────────────────────

let mulawEncodeTable = null;
let mulawDecodeTable = null;

function mulawEncodeSample(sample) {
    const sign = sample < 0 ? 0x80 : 0;
    let value = Math.min(Math.abs(sample), 32635) + 0x84;
    let exponent = 7;
    for (let mask = 0x4000; exponent > 0 && !(value & mask); mask >>= 1) exponent -= 1;
    const mantissa = (value >> (exponent + 3)) & 0x0f;
    return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function encodeTable() {
    if (!mulawEncodeTable) {
        mulawEncodeTable = new Uint8Array(65536);
        for (let value = 0; value < 65536; value += 1) mulawEncodeTable[value] = mulawEncodeSample(value - 32768);
    }
    return mulawEncodeTable;
}

function decodeTable() {
    if (!mulawDecodeTable) {
        mulawDecodeTable = new Int16Array(256);
        for (let byte = 0; byte < 256; byte += 1) {
            const b = ~byte & 0xff;
            const exponent = (b >> 4) & 0x07;
            const sample = ((((b & 0x0f) << 3) + 0x84) << exponent) - 0x84;
            mulawDecodeTable[byte] = b & 0x80 ? -sample : sample;
        }
    }
    return mulawDecodeTable;
}

function pcm16Samples(audio) {
    if (audio instanceof Int16Array) return audio;
    const bytes = toBytes(audio);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = new Int16Array(Math.floor(bytes.byteLength / 2));
    for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true);
    return samples;
}

/**
 * 24 kHz PCM16 (Int16Array, bytes or base64) -> 16 kHz mu-law bytes. Every 3 input
 * samples give 2 outputs; a trailing 1-2 samples are dropped (sessions carry them over).
 */
export function encodeMulaw16k(pcm16At24k) {
    const samples = pcm16Samples(pcm16At24k);
    const table = encodeTable();
    const usable = samples.length - (samples.length % 3);
    const out = new Uint8Array((usable / 3) * 2);
    for (let i = 0, o = 0; i < usable; i += 3) {
        out[o++] = table[samples[i] + 32768];
        out[o++] = table[((samples[i + 1] + samples[i + 2]) >> 1) + 32768];
    }
    return out;
}

/** 16 kHz mu-law bytes (or base64) -> 24 kHz PCM16 samples. */
export function decodeMulaw16k(mulaw) {
    const bytes = toBytes(mulaw);
    const table = decodeTable();
    const pairs = Math.floor(bytes.length / 2);
    const out = new Int16Array(pairs * 3);
    for (let i = 0, o = 0; i < pairs * 2; i += 2) {
        const x0 = table[bytes[i]];
        const x1 = table[bytes[i + 1]];
        out[o++] = x0;
        out[o++] = Math.floor((x0 + 2 * x1) / 3); // same rounding as the server
        out[o++] = x1;
    }
    return out;
}

function int16ToBytes(samples) {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let index = 0; index < samples.length; index += 1) view.setInt16(index * 2, samples[index], true);
    return bytes;
}

function toBytes(audio) {
    if (typeof audio === 'string') return base64ToBytes(audio);
    if (audio instanceof Uint8Array) return audio;
    if (ArrayBuffer.isView(audio)) return new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength);
    if (audio instanceof ArrayBuffer) return new Uint8Array(audio);
    throw new TypeError('audio must be a base64 string, ArrayBuffer or typed array');
}

// ── Access tokens and URLs ───────────────────────────────────────────────────

function toHex(buffer) {
    return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Create a one-time access token for a workflow external WebSocket protected by
 * a secret: `<expiry>.<hex HMAC-SHA256(secret, "<publicToken>:<expiry>")>`.
 *
 * `scope: 'own'` signs `<expiry>.own.<hex HMAC-SHA256(secret, "<publicToken>:<expiry>:own")>`:
 * the connection then only sees (and can only control) the runs it starts. Use it
 * for public frontends such as chat widgets, so visitors never see each other's runs.
 *
 * `ttlSeconds` is 1 to MAX_TOKEN_TTL_SECONDS (an hour): the server refuses longer-lived tokens.
 *
 * Keep the secret on a server — never ship it to browsers.
 */
export async function createAccessToken(publicToken, secret, { ttlSeconds = DEFAULT_TOKEN_TTL_SECONDS, now = Date.now(), scope } = {}) {
    if (scope && scope !== 'own') throw new Error(`Unknown token scope ${scope}`);
    return signToken(publicToken, secret, { ttlSeconds, now, scope });
}

async function signToken(publicToken, secret, { ttlSeconds, now = Date.now(), scope }) {
    if (!publicToken || !secret) throw new Error('publicToken and secret are required');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
        throw new Error(`ttlSeconds must be a whole number from 1 to ${MAX_TOKEN_TTL_SECONDS}`);
    }
    const expiry = Math.floor(now / 1000) + ttlSeconds;
    const signature = await hmacHex(secret, scope ? `${publicToken}:${expiry}:${scope}` : `${publicToken}:${expiry}`);
    return scope ? `${expiry}.${scope}.${signature}` : `${expiry}.${signature}`;
}

/**
 * Let somebody you don't know start one run, with inputs you choose here. They can't read or
 * change the inputs, start another run, or see prompts and the outputs of steps.
 *
 * Call it on your server and send the result to the page or app as JSON. There:
 *
 *     const client = new EolasWorkflowClient({ url, accessToken: token, reconnect: false });
 *     await client.connect();
 *     const run = await client.run(inputs);
 *
 * `url` is the one in the Workflow SDK node. `ttlSeconds` is how long the visitor has to connect.
 */
export async function visitorAccess(url, secret, inputs = {}, { ttlSeconds = DEFAULT_VISITOR_TTL_SECONDS } = {}) {
    if (!secret) throw new Error('The secret is required');
    if (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs)) throw new TypeError('inputs must be an object');
    const { baseUrl, publicToken } = parseWorkflowUrl(url);
    const encoder = new TextEncoder();
    const subtle = webCrypto();
    // What the server reads: nonce + AES-256-GCM(inputs) + tag.
    const key = await subtle.importKey('raw', await hmac(secret, 'eolas:run-inputs'), 'AES-GCM', false, ['encrypt']);
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const data = await subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: encoder.encode(publicToken) }, key, encoder.encode(JSON.stringify(inputs)));
    const bytes = new Uint8Array(nonce.length + data.byteLength);
    bytes.set(nonce);
    bytes.set(new Uint8Array(data), nonce.length);
    const sealed = bytesToBase64(bytes);
    // The token names these inputs, so it can't start a run with others.
    const scope = `once-${toHex(await subtle.digest('SHA-256', encoder.encode(sealed)))}`;
    const token = await signToken(publicToken, secret, { ttlSeconds, scope });
    return { url: websocketUrl(baseUrl, publicToken), token, inputs: { sealed } };
}

/** Split an external WebSocket URL into its base URL and public token. */
export function parseWorkflowUrl(url) {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^(.*)\/api\/wf-external\/([^/]+)\/?$/);
    if (!match) throw new Error('Expected a URL ending in /api/wf-external/<token>');
    return { baseUrl: `${parsed.protocol}//${parsed.host}${match[1]}`, publicToken: decodeURIComponent(match[2]) };
}

function websocketUrl(baseUrl, publicToken) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    if (parsed.hostname.endsWith('.eolas.cloud')) parsed.protocol = 'wss:';
    const path = parsed.pathname.replace(/\/$/, '');
    return `${parsed.protocol}//${parsed.host}${path}/api/wf-external/${encodeURIComponent(publicToken)}`;
}

/**
 * Whether the connection goes through a relay (<name>.eolas.cloud).
 * It only forwards text messages; binary ones are lost. api.eolas.cloud is the server itself.
 */
function isRelay(baseUrl) {
    const { hostname } = new URL(baseUrl);
    return hostname.endsWith('.eolas.cloud') && hostname !== 'api.eolas.cloud';
}

function webCrypto() {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error('WebCrypto (crypto.subtle) is not available in this runtime');
    return subtle;
}

/** HMAC-SHA256 of `message` with `secret` (WebCrypto, browsers and Node). */
async function hmac(secret, message) {
    const encoder = new TextEncoder();
    const key = await webCrypto().importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return webCrypto().sign('HMAC', key, typeof message === 'string' ? encoder.encode(message) : message);
}

async function hmacHex(secret, message) {
    return toHex(await hmac(secret, message));
}

/**
 * The `X-Eolas-Signature` header for a webhook with signed requests on (Eolas Cloud format):
 * `t=<unix time>,v1=<hex HMAC-SHA256(signingSecret, "<t>.<raw body>")>`.
 * Sign the exact body you send. Signatures are accepted for 5 minutes, once.
 */
export async function signWebhookBody(signingSecret, body, { now = Date.now() } = {}) {
    if (!signingSecret) throw new Error('signingSecret is required');
    const t = Math.floor(now / 1000);
    const encoder = new TextEncoder();
    const bytes = typeof body === 'string' ? encoder.encode(body)
        : ArrayBuffer.isView(body) ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
            : new Uint8Array(body ?? new ArrayBuffer(0));
    const message = new Uint8Array(encoder.encode(`${t}.`).length + bytes.length);
    message.set(encoder.encode(`${t}.`));
    message.set(bytes, message.length - bytes.length);
    return `t=${t},v1=${await hmacHex(signingSecret, message)}`;
}

/**
 * Trigger a workflow through its webhook. Body fields become `{{input.<key>}}`.
 * Resolves with `{ status: 'accepted', runId, workflowId }` (the run continues asynchronously).
 *
 * `signingSecret`: the webhook's signing secret when signed requests (Eolas Cloud format) are on;
 * the body is then signed with `X-Eolas-Signature`. Keep it on a server.
 *
 * Failures throw an Error with `status` (e.g. 401 bad signature, 402 out of credits,
 * 429 rate or daily limit) and the server's message.
 */
export async function triggerWebhook(url, inputs = {}, { method = 'POST', fetch: fetchImpl = globalThis.fetch, headers = {}, signingSecret } = {}) {
    if (!fetchImpl) throw new Error('fetch is not available; pass { fetch }');
    const body = method === 'GET' ? undefined : JSON.stringify(inputs);
    const signed = signingSecret ? { 'X-Eolas-Signature': await signWebhookBody(signingSecret, body ?? '') } : {};
    const response = await fetchImpl(url, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers, ...signed },
        body,
    });
    let result = {};
    try {
        result = await response.json();
    } catch {
        // Non-JSON error bodies fall through to the status check.
    }
    if (!response.ok) {
        const error = new Error(result.error || `Webhook failed with HTTP ${response.status}`);
        error.status = response.status;
        throw error;
    }
    return { status: result.status, runId: result.run_id, workflowId: result.workflow_id };
}

// ── Realtime voice session ───────────────────────────────────────────────────

/**
 * A live realtime_speech node session. Input audio is 24 kHz mono PCM16; model
 * audio arrives as PCM16 at `sampleRate` (usually 24 kHz).
 *
 * Events: ready, audio ({ data: Uint8Array, base64, sampleRate }), transcript
 * ({ index, speaker, delta, text }), speechStarted, responseStarted,
 * responseEnded ({ interrupted }), tool ({ name, result }), timeout, end.
 */
export class RealtimeSession extends Emitter {
    constructor(run, nodeKey, config = {}) {
        super();
        this.run = run;
        this.nodeKey = nodeKey;
        this.config = config;
        this.ready = false;
        this.ended = false;
        this.transcript = [];
        this.audioFormat = 'pcm16';
        this._readyPromise = null;
        this._requestedFormat = null;
        this._pendingAudio = []; // held between start({ audioFormat }) and realtime_ready
        this._carry = new Int16Array(0); // samples left over by the 3:2 mu-law resampler
    }

    _send(type, extra = {}) {
        if (this.ended) return;
        this.run.client.send({ type, run_id: this.run.id, node_key: this.nodeKey, ...extra });
    }

    /**
     * Route this connection's binary frames to the session. Resolves when the server confirms.
     * `audioFormat: 'mulaw16k'` asks for compact audio on this connection (slow links);
     * `session.audioFormat` then says what the server agreed to ('pcm16' on older servers).
     */
    start({ audioFormat } = {}) {
        if (!this._readyPromise) {
            this._readyPromise = new Promise((resolve) => {
                if (this.ready) resolve(this);
                else this.once('ready', () => resolve(this));
            });
            if (audioFormat && audioFormat !== 'pcm16') {
                if (!REALTIME_AUDIO_FORMATS.includes(audioFormat)) throw new Error(`Unknown realtime audio format ${audioFormat}`);
                this._requestedFormat = audioFormat;
                this._send('realtime_audio_start', { audio_format: audioFormat });
            } else {
                this._send('realtime_audio_start');
            }
        }
        return this._readyPromise;
    }

    /**
     * Send microphone audio: 24 kHz mono PCM16 as base64, ArrayBuffer or typed array.
     * With a compact audioFormat the SDK encodes it before sending.
     */
    sendAudio(audio) {
        if (this.ended) return;
        if (this._requestedFormat && !this.ready) {
            // The server decodes this connection with the new format as soon as it
            // handles realtime_audio_start: hold audio until realtime_ready settles it.
            this._pendingAudio.push(audio);
            return;
        }
        if (this.audioFormat === 'mulaw16k') {
            this._sendMulaw(audio);
            return;
        }
        if (this.ready && typeof audio !== 'string') {
            this._sendBytes(toBytes(audio));
            return;
        }
        this._send('realtime_audio_chunk', { audio_b64: typeof audio === 'string' ? audio : bytesToBase64(toBytes(audio)) });
    }

    _sendMulaw(audio) {
        const incoming = pcm16Samples(audio);
        const samples = new Int16Array(this._carry.length + incoming.length);
        samples.set(this._carry);
        samples.set(incoming, this._carry.length);
        const usable = samples.length - (samples.length % 3);
        this._carry = samples.slice(usable);
        if (!usable) return;
        const encoded = encodeMulaw16k(samples.subarray(0, usable));
        if (typeof audio === 'string') this._send('realtime_audio_chunk', { audio_b64: bytesToBase64(encoded) });
        else this._sendBytes(encoded);
    }

    /** Binary where it arrives (less data), base64 text through the relay. */
    _sendBytes(bytes) {
        if (isRelay(this.run.client.baseUrl)) this._send('realtime_audio_chunk', { audio_b64: bytesToBase64(bytes) });
        else this.run.client.sendBinary(bytes);
    }

    /** End the user's turn: the model answers the audio sent since the last commit. */
    commit() { this._send('realtime_audio_commit'); }

    /** Discard audio sent since the last commit. */
    clear() { this._send('realtime_audio_clear'); }

    /** Send a typed message instead of audio. */
    sendText(text) { if (text) this._send('realtime_text', { text: String(text) }); }

    /** Stop the model's current reply; `playedMs` is how much of it the user heard. */
    interrupt(playedMs) {
        this._send('realtime_interrupt', Number.isFinite(playedMs) ? { played_ms: Math.round(playedMs) } : {});
    }

    /** Hang up. The workflow continues with the transcript as this node's output. */
    end() {
        this._send('realtime_end');
    }

    _handle(message) {
        switch (message.type) {
            case 'realtime_ready': {
                this.ready = true;
                this.audioFormat = REALTIME_AUDIO_FORMATS.includes(message.audio_format) ? message.audio_format : 'pcm16';
                const held = this._pendingAudio.splice(0);
                this.emit('ready', this);
                for (const audio of held) this.sendAudio(audio);
                break;
            }
            case 'node_data':
                if (message.stream === 'audio' && message.payload_b64) {
                    if (message.audio_format === 'mulaw') {
                        // Compact audio: hand the app 24 kHz PCM16 like always.
                        const data = int16ToBytes(decodeMulaw16k(message.payload_b64));
                        this.emit('audio', { data, base64: bytesToBase64(data), sampleRate: REALTIME_SAMPLE_RATE });
                    } else {
                        this.emit('audio', {
                            data: base64ToBytes(message.payload_b64),
                            base64: message.payload_b64,
                            sampleRate: message.sample_rate || REALTIME_SAMPLE_RATE,
                        });
                    }
                }
                break;
            case 'node_transcript': {
                const part = message.payload || {};
                const turn = { index: part.index, speaker: part.speaker || 'assistant', delta: part.delta || '', text: part.transcript || '' };
                const existing = this.transcript.findIndex((item) => item.index === turn.index);
                if (existing >= 0) this.transcript[existing] = turn;
                else this.transcript.push(turn);
                this.emit('transcript', turn);
                break;
            }
            case 'node_realtime_input_speech_start':
                this.emit('speechStarted');
                break;
            case 'node_realtime_output_speech_start':
                this.emit('responseStarted');
                break;
            case 'node_realtime_output_speech_end':
                this.emit('responseEnded', { interrupted: Boolean(message.interrupted) });
                break;
            case 'node_realtime_tool':
            case 'node_realtime_stop':
                this.emit('tool', { name: message.function, result: message.result });
                break;
            case 'node_realtime_timeout':
                this.emit('timeout', { timeout: message.timeout });
                break;
            case 'node_realtime_session_end':
                this._finish();
                break;
            default:
                break;
        }
    }

    _finish() {
        if (this.ended) return;
        this.ended = true;
        this.emit('end', { transcript: this.transcript });
    }
}

// ── Workflow run ─────────────────────────────────────────────────────────────

/**
 * One workflow run. Events: event (every raw message), node ({ key, status, output, error }),
 * input ({ nodeKey, message, fields, type, requiredFiles }), stt ({ nodeKey, autoRecord }),
 * tts ({ nodeKey, text, requireConfirmation }), text ({ nodeKey, delta }), file ({ nodeKey, ... }),
 * realtime (RealtimeSession), paused, resumed, finished (RunResult).
 */
export class WorkflowRun extends Emitter {
    constructor(client, id, workflowId) {
        super();
        this.client = client;
        this.id = id;
        this.workflowId = workflowId;
        this.status = 'running';
        this.nodes = {};
        this.outputs = {};
        this.pendingInput = null;
        this.realtime = null;
        this.error = null;
        this.done = new Promise((resolve) => { this._resolveDone = resolve; });
    }

    /** Answer a paused node (human form, file request, TTS confirmation). */
    resume(nodeKey, inputData = {}) {
        this.client.send({ type: 'resume', run_id: this.id, node_key: nodeKey, input_data: inputData });
        if (this.pendingInput?.nodeKey === nodeKey) this.pendingInput = null;
    }

    /** Answer the current pending input. */
    respond(inputData = {}) {
        if (!this.pendingInput) throw new Error('This run is not waiting for input');
        this.resume(this.pendingInput.nodeKey, inputData);
    }

    /** Answer a paused STT node with recorded audio; the server transcribes it. */
    sendSttAudio(nodeKey, audio, mimeType = 'audio/webm') {
        const audioB64 = typeof audio === 'string' ? audio : bytesToBase64(toBytes(audio));
        this.client.send({ type: 'stt_audio', run_id: this.id, node_key: nodeKey, audio_b64: audioB64, mime_type: mimeType });
    }

    cancel() {
        this.client.send({ type: 'cancel', run_id: this.id });
    }

    /** The output of the last node that produced one. */
    get finalOutput() {
        const keys = Object.keys(this.nodes).filter((key) => this.nodes[key].status === 'completed');
        for (let index = keys.length - 1; index >= 0; index -= 1) {
            const value = this.outputs[keys[index]];
            if (value) return value;
        }
        return '';
    }

    _setNode(key, patch) {
        const node = { key, ...(this.nodes[key] || {}), ...patch };
        this.nodes[key] = node;
        this.emit('node', node);
        return node;
    }

    _handle(message) {
        this.emit('event', message);
        const key = message.node_key;
        if (this.realtime && key === this.realtime.nodeKey && (message.type?.startsWith('node_realtime') || message.type === 'node_transcript'
            || (message.type === 'node_data' && message.node_type === 'realtime_speech') || message.type === 'realtime_ready')) {
            this.realtime._handle(message);
            if (message.type === 'node_realtime_session_end') this.realtime = null;
            return;
        }
        switch (message.type) {
            case 'node_started':
                this._setNode(key, { status: 'running' });
                break;
            case 'node_completed':
                if (message.output_preview !== undefined) this.outputs[key] = message.output_preview;
                this._setNode(key, { status: 'completed', output: message.output_preview ?? '' });
                break;
            case 'node_failed':
                this._setNode(key, { status: 'failed', error: message.error || '' });
                break;
            case 'node_skipped':
                this._setNode(key, { status: 'skipped' });
                break;
            case 'node_paused':
                this.pendingInput = {
                    nodeKey: key,
                    message: message.message || '',
                    fields: message.form_fields || [],
                    type: message.pause_type || message.node_type || 'human',
                    requiredFiles: message.required_files || [],
                };
                this._setNode(key, { status: 'paused' });
                this.emit('input', this.pendingInput);
                break;
            case 'node_stt':
                this.emit('stt', { nodeKey: key, autoRecord: Boolean(message.auto_record) });
                break;
            case 'stt_result':
                this.emit('sttResult', { nodeKey: key, text: message.text });
                break;
            case 'node_tts':
                this.emit('tts', {
                    nodeKey: key, text: message.text, autoPlay: message.auto_play,
                    requireConfirmation: Boolean(message.require_confirmation),
                });
                break;
            case 'node_text_chunk':
                this.emit('text', { nodeKey: key, delta: message.delta || '' });
                break;
            case 'node_file_preview':
                this.emit('file', { nodeKey: key, filename: message.filename, mimeType: message.mime_type, base64: message.file_data });
                break;
            case 'node_realtime_speech':
                this.realtime = new RealtimeSession(this, key, message.config || {});
                this.emit('realtime', this.realtime);
                break;
            case 'workflow_paused':
                this.status = 'paused';
                this.emit('paused');
                break;
            case 'workflow_resumed':
                this.status = 'running';
                this.emit('resumed');
                break;
            default:
                if (TERMINAL_EVENTS.has(message.type)) this._finish(message);
                break;
        }
    }

    _finish(message) {
        if (this._finished) return;
        this._finished = true;
        this.realtime?._finish();
        this.status = message.type === 'workflow_cancelled' ? 'cancelled' : (message.status || 'completed');
        this.error = message.error || null;
        Object.assign(this.outputs, message.outputs || {});
        this.pendingInput = null;
        const result = { runId: this.id, status: this.status, outputs: { ...this.outputs }, finalOutput: this.finalOutput, error: this.error };
        this.emit('finished', result);
        this._resolveDone(result);
    }
}

// ── Client ───────────────────────────────────────────────────────────────────

/**
 * Connection to one workflow's external WebSocket.
 *
 * Options:
 *   url            full `ws(s)://host/api/wf-external/<token>` (or https URL), or
 *   baseUrl + publicToken
 *   secret         workflow secret — server-side only; tokens are signed per connection
 *   getAccessToken async () => token from your backend (browser apps)
 *   accessToken    a single pre-signed token (one connection, no reconnect)
 *   WebSocket      WebSocket implementation (defaults to globalThis.WebSocket)
 *   reconnect      reconnect after unexpected disconnects (default true)
 *   reconnectDelayMs  first retry delay, doubles up to 30 s (default 1000)
 *
 * Events: open (WorkflowInfo), close, error, event (raw message), run (WorkflowRun — including
 * runs started elsewhere: Workflows screen, cron, webhook).
 */
export class EolasWorkflowClient extends Emitter {
    constructor(options = {}) {
        super();
        if (options.url) {
            const { baseUrl, publicToken } = parseWorkflowUrl(options.url);
            this.baseUrl = baseUrl;
            this.publicToken = publicToken;
        } else {
            this.baseUrl = options.baseUrl;
            this.publicToken = options.publicToken;
        }
        if (!this.baseUrl || !this.publicToken) throw new Error('Pass url, or baseUrl and publicToken');
        this.options = { reconnect: true, reconnectDelayMs: 1000, ...options };
        this.WebSocket = options.WebSocket || globalThis.WebSocket;
        if (!this.WebSocket) throw new Error('No WebSocket implementation; pass { WebSocket } (e.g. from the "ws" package)');
        this.info = null;
        this.runs = new Map();
        this._ws = null;
        this._pendingRuns = [];
        this._closedByUser = false;
        this._retryDelay = this.options.reconnectDelayMs;
        this._usedStaticToken = false;
    }

    get connected() {
        return Boolean(this._ws && this._ws.readyState === 1 && this.info);
    }

    async _accessToken() {
        const { secret, getAccessToken, accessToken } = this.options;
        if (secret) return createAccessToken(this.publicToken, secret);
        if (getAccessToken) return getAccessToken(this.publicToken);
        if (accessToken) {
            if (this._usedStaticToken) throw new Error('accessToken is single-use; pass getAccessToken or secret to reconnect');
            this._usedStaticToken = true;
            return accessToken;
        }
        return null;
    }

    /** Open the connection. Resolves with { workflowId, title, inputSchema }. */
    async connect() {
        this._closedByUser = false;
        if (this.connected) return this.info;
        const token = await this._accessToken();
        const url = new URL(websocketUrl(this.baseUrl, this.publicToken));
        url.searchParams.set('client', `js/${VERSION}`); // shown in Run History, next to the run
        if (token) url.searchParams.set('t', token);
        return new Promise((resolve, reject) => {
            let settled = false;
            const ws = new this.WebSocket(url.toString());
            ws.binaryType = 'arraybuffer';
            this._ws = ws;
            ws.onmessage = (event) => {
                if (typeof event.data !== 'string') return;
                let message;
                try {
                    message = JSON.parse(event.data);
                } catch {
                    return;
                }
                if (message.type === 'connected') {
                    this.info = { workflowId: message.workflow_id, title: message.workflow_title, inputSchema: message.input_schema || [] };
                    this._retryDelay = this.options.reconnectDelayMs;
                    if (!settled) {
                        settled = true;
                        resolve(this.info);
                    }
                    this.emit('open', this.info);
                    return;
                }
                this._handle(message);
            };
            ws.onerror = (event) => {
                const error = new Error(event?.message || 'WebSocket error (check the URL, access token and whitelist)');
                this.emit('error', error);
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            };
            ws.onclose = (event) => {
                const wasOpen = Boolean(this.info);
                this.info = null;
                this._ws = null;
                for (const pending of this._pendingRuns.splice(0)) pending.reject(new Error('Connection closed before the run started'));
                this.emit('close', { code: event?.code, reason: event?.reason });
                if (!settled) {
                    settled = true;
                    reject(new Error(`Connection closed (${event?.code ?? 'unknown'}${event?.reason ? `: ${event.reason}` : ''})`));
                }
                if (!this._closedByUser && wasOpen && this.options.reconnect) this._scheduleReconnect();
            };
        });
    }

    _scheduleReconnect() {
        const delay = this._retryDelay;
        this._retryDelay = Math.min(this._retryDelay * 2, 30000);
        setTimeout(() => {
            if (this._closedByUser) return;
            this.connect().catch((error) => {
                this.emit('error', error);
                if (!this._closedByUser) this._scheduleReconnect();
            });
        }, delay);
    }

    close() {
        this._closedByUser = true;
        this._ws?.close();
    }

    /** Send a raw protocol message. */
    send(message) {
        if (!this._ws || this._ws.readyState !== 1) throw new Error('Not connected');
        this._ws.send(JSON.stringify(message));
    }

    sendBinary(bytes) {
        if (!this._ws || this._ws.readyState !== 1) throw new Error('Not connected');
        this._ws.send(bytes);
    }

    /**
     * Start a run. Resolves with the WorkflowRun once the server accepted it;
     * `await run.done` for { status, outputs, finalOutput, error }.
     */
    run(inputs = {}, { timeoutMs = 15000 } = {}) {
        return new Promise((resolve, reject) => {
            const pending = { resolve, reject, timer: null };
            pending.timer = setTimeout(() => {
                this._pendingRuns = this._pendingRuns.filter((item) => item !== pending);
                reject(new Error('Timed out waiting for the run to start'));
            }, timeoutMs);
            const finish = (fn) => (value) => {
                clearTimeout(pending.timer);
                fn(value);
            };
            pending.resolve = finish(resolve);
            pending.reject = finish(reject);
            this._pendingRuns.push(pending);
            try {
                this.send({ type: 'run', input_data: inputs });
            } catch (error) {
                this._pendingRuns = this._pendingRuns.filter((item) => item !== pending);
                pending.reject(error);
            }
        });
    }

    /** Run and wait for the result in one call. */
    async runAndWait(inputs = {}, options = {}) {
        const run = await this.run(inputs, options);
        return run.done;
    }

    _runFor(runId, workflowId) {
        let run = this.runs.get(runId);
        if (!run) {
            run = new WorkflowRun(this, runId, workflowId ?? this.info?.workflowId);
            this.runs.set(runId, run);
            run.done.then(() => {
                // Forget finished runs later without keeping Node processes alive.
                const timer = setTimeout(() => this.runs.delete(runId), 60000);
                timer.unref?.();
            });
            this.emit('run', run);
        }
        return run;
    }

    _handle(message) {
        this.emit('event', message);
        if (message.type === 'run_started') {
            const run = this._runFor(message.run_id, message.workflow_id);
            this._pendingRuns.shift()?.resolve(run);
            return;
        }
        if (message.type === 'error') {
            const error = new Error(message.message || 'Workflow error');
            if (this._pendingRuns.length && !message.run_id) this._pendingRuns.shift().reject(error);
            else this.emit('error', error);
            return;
        }
        if (message.run_id == null) return;
        // Sub-workflow runs report under their own run id; only top-level runs are tracked.
        if (message.workflow_id != null && this.info && message.workflow_id !== this.info.workflowId) return;
        this._runFor(message.run_id, message.workflow_id)._handle(message);
    }
}

export default EolasWorkflowClient;
