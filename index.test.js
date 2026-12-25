import assert from 'node:assert/strict';
import { createDecipheriv, createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
    EolasWorkflowClient,
    base64ToBytes,
    bytesToBase64,
    createAccessToken,
    decodeMulaw16k,
    encodeMulaw16k,
    floatTo16BitPcm,
    parseWorkflowUrl,
    triggerWebhook,
    signWebhookBody,
    visitorAccess,
    MAX_TOKEN_TTL_SECONDS,
} from './index.js';

class FakeSocket {
    static instances = [];

    constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.sent = [];
        FakeSocket.instances.push(this);
        queueMicrotask(() => {
            this.readyState = 1;
            this.receive({ type: 'connected', workflow_id: 7, workflow_title: 'Weather', input_schema: [{ key: 'city' }] });
        });
    }

    send(data) {
        this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
    }

    close() {
        this.readyState = 3;
        this.onclose?.({ code: 1000 });
    }

    receive(message) {
        this.onmessage?.({ data: JSON.stringify(message) });
    }

    lastSent() {
        return this.sent.at(-1);
    }
}

const URL_ = 'https://example.eolas.cloud/api/wf-external/pub123'; // through the relay
const DIRECT_URL = 'https://api.eolas.cloud/api/wf-external/pub123';

async function connected(options = {}) {
    FakeSocket.instances = [];
    const client = new EolasWorkflowClient({ url: URL_, WebSocket: FakeSocket, reconnect: false, ...options });
    const info = await client.connect();
    return { client, info, socket: FakeSocket.instances.at(-1) };
}

test('connect resolves with workflow info and uses wss for eolas.cloud', async () => {
    const { info, socket } = await connected();
    assert.deepEqual(info, { workflowId: 7, title: 'Weather', inputSchema: [{ key: 'city' }] });
    const { version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    assert.equal(socket.url, `wss://example.eolas.cloud/api/wf-external/pub123?client=js%2F${version}`);
});

test('access tokens match the server HMAC and are added to the URL', async () => {
    const now = Date.UTC(2026, 0, 1);
    const token = await createAccessToken('pub123', 's3cret', { ttlSeconds: 30, now });
    const expiry = Math.floor(now / 1000) + 30;
    const expected = createHmac('sha256', 's3cret').update(`pub123:${expiry}`).digest('hex');
    assert.equal(token, `${expiry}.${expected}`);

    const { socket } = await connected({ secret: 's3cret' });
    assert.match(new URL(socket.url).searchParams.get('t'), /^\d+\.[0-9a-f]{64}$/);
});

test('scoped access tokens sign the scope so it cannot be stripped', async () => {
    const now = Date.UTC(2026, 0, 1);
    const token = await createAccessToken('pub123', 's3cret', { ttlSeconds: 30, now, scope: 'own' });
    const expiry = Math.floor(now / 1000) + 30;
    const expected = createHmac('sha256', 's3cret').update(`pub123:${expiry}:own`).digest('hex');
    assert.equal(token, `${expiry}.own.${expected}`);
    await assert.rejects(createAccessToken('pub123', 's3cret', { scope: 'all' }), /Unknown token scope/);
});

test('visitorAccess seals the inputs and signs a token for only them', async () => {
    const inputs = { instructions: 'SECRET Olá 🌿' };
    const access = await visitorAccess('https://api.eolas.cloud/api/wf-external/pub%2F1', 's3cret', inputs);
    assert.equal(access.url, 'wss://api.eolas.cloud/api/wf-external/pub%2F1');
    const [expiry, scope, signature] = access.token.split('.');
    assert.ok(Math.abs(Number(expiry) - Date.now() / 1000 - 300) < 5);
    assert.equal(scope, `once-${createHash('sha256').update(access.inputs.sealed).digest('hex')}`);
    assert.equal(signature, createHmac('sha256', 's3cret').update(`pub/1:${expiry}:${scope}`).digest('hex'));

    const sealed = Buffer.from(access.inputs.sealed, 'base64');
    const open = createDecipheriv('aes-256-gcm', createHmac('sha256', 's3cret').update('eolas:run-inputs').digest(), sealed.subarray(0, 12));
    open.setAAD(Buffer.from('pub/1'));
    open.setAuthTag(sealed.subarray(-16));
    assert.deepEqual(JSON.parse(open.update(sealed.subarray(12, -16), null, 'utf8') + open.final('utf8')), inputs);
    assert.notEqual((await visitorAccess(URL_, 's', inputs)).inputs.sealed, (await visitorAccess(URL_, 's', inputs)).inputs.sealed);

    await assert.rejects(visitorAccess(URL_, '', {}), /secret/);
    await assert.rejects(visitorAccess(URL_, 's', ['a']), /object/);
    await assert.rejects(visitorAccess(URL_, 's', {}, { ttlSeconds: 3601 }), /ttlSeconds/);
});

test('run resolves with a WorkflowRun and done carries full outputs', async () => {
    const { client, socket } = await connected();
    const pending = client.run({ city: 'Dublin' });
    assert.deepEqual(socket.lastSent(), { type: 'run', input_data: { city: 'Dublin' } });
    socket.receive({ type: 'run_started', run_id: 41, workflow_id: 7 });
    const run = await pending;
    assert.equal(run.id, 41);

    const nodes = [];
    run.on('node', (node) => nodes.push(`${node.key}:${node.status}`));
    socket.receive({ type: 'node_started', run_id: 41, workflow_id: 7, node_key: 'fetch' });
    socket.receive({ type: 'node_completed', run_id: 41, workflow_id: 7, node_key: 'fetch', output_preview: 'short' });
    socket.receive({ type: 'node_completed', run_id: 99, workflow_id: 7, node_key: 'other' });
    socket.receive({
        type: 'workflow_completed', run_id: 41, workflow_id: 7, status: 'completed',
        outputs: { fetch: 'the full untruncated output' },
    });

    const result = await run.done;
    assert.deepEqual(nodes, ['fetch:running', 'fetch:completed']);
    assert.equal(result.status, 'completed');
    assert.equal(result.finalOutput, 'the full untruncated output');
    assert.ok(client.runs.has(99), 'runs started elsewhere are tracked too');
});

test('server errors reject a pending run', async () => {
    const { client, socket } = await connected();
    const pending = client.run();
    socket.receive({ type: 'error', message: 'Workflow has no nodes' });
    await assert.rejects(pending, /no nodes/);
});

test('human input, stt and cancel send the protocol messages', async () => {
    const { client, socket } = await connected();
    const pending = client.run();
    socket.receive({ type: 'run_started', run_id: 5, workflow_id: 7 });
    const run = await pending;

    const inputs = [];
    run.on('input', (input) => inputs.push(input));
    socket.receive({
        type: 'node_paused', run_id: 5, workflow_id: 7, node_key: 'approve',
        message: 'Send it?', form_fields: [{ key: 'decision' }], node_type: 'human',
    });
    assert.equal(inputs[0].nodeKey, 'approve');
    run.respond({ decision: 'yes' });
    assert.deepEqual(socket.lastSent(), { type: 'resume', run_id: 5, node_key: 'approve', input_data: { decision: 'yes' } });
    assert.equal(run.pendingInput, null);

    run.sendSttAudio('listen', new Uint8Array([1, 2, 3]), 'audio/wav');
    assert.deepEqual(socket.lastSent(), { type: 'stt_audio', run_id: 5, node_key: 'listen', audio_b64: 'AQID', mime_type: 'audio/wav' });

    run.cancel();
    assert.deepEqual(socket.lastSent(), { type: 'cancel', run_id: 5 });
});

test('realtime session streams audio and transcripts', async () => {
    const { client, socket } = await connected({ url: DIRECT_URL });
    const pending = client.run();
    socket.receive({ type: 'run_started', run_id: 8, workflow_id: 7 });
    const run = await pending;

    const sessions = [];
    run.on('realtime', (session) => sessions.push(session));
    socket.receive({ type: 'node_realtime_speech', run_id: 8, workflow_id: 7, node_key: 'voice', config: { voice: 'alloy' } });
    const session = sessions[0];
    assert.equal(session.nodeKey, 'voice');

    session.sendAudio('AAA=');
    assert.deepEqual(socket.lastSent(), { type: 'realtime_audio_chunk', run_id: 8, node_key: 'voice', audio_b64: 'AAA=' });

    const ready = session.start();
    assert.deepEqual(socket.lastSent(), { type: 'realtime_audio_start', run_id: 8, node_key: 'voice' });
    socket.receive({ type: 'realtime_ready', run_id: 8, node_key: 'voice', audio_format: 'pcm16' });
    await ready;
    session.sendAudio(new Int16Array([1, -1]));
    assert.ok(socket.lastSent() instanceof Uint8Array, 'binary frames after start');
    session.commit();
    assert.equal(socket.lastSent().type, 'realtime_audio_commit');

    const audio = [];
    const turns = [];
    session.on('audio', (chunk) => audio.push(chunk));
    session.on('transcript', (turn) => turns.push(turn.text));
    socket.receive({ type: 'node_data', run_id: 8, workflow_id: 7, node_key: 'voice', node_type: 'realtime_speech', stream: 'audio', payload_b64: 'AQI=', sample_rate: 24000 });
    socket.receive({ type: 'node_transcript', run_id: 8, workflow_id: 7, node_key: 'voice', payload: { index: 0, speaker: 'assistant', delta: 'Hi', transcript: 'Hi' } });
    socket.receive({ type: 'node_transcript', run_id: 8, workflow_id: 7, node_key: 'voice', payload: { index: 0, speaker: 'assistant', delta: '!', transcript: 'Hi!' } });
    assert.deepEqual([...audio[0].data], [1, 2]);
    assert.deepEqual(turns, ['Hi', 'Hi!']);
    assert.equal(session.transcript.length, 1);

    const ended = new Promise((resolve) => session.on('end', resolve));
    socket.receive({ type: 'node_realtime_session_end', run_id: 8, workflow_id: 7, node_key: 'voice' });
    await ended;
    assert.equal(run.realtime, null);
});

async function realtimeSession(url = DIRECT_URL) {
    const { client, socket } = await connected({ url });
    const pending = client.run();
    socket.receive({ type: 'run_started', run_id: 8, workflow_id: 7 });
    const run = await pending;
    const sessions = [];
    run.on('realtime', (session) => sessions.push(session));
    socket.receive({ type: 'node_realtime_speech', run_id: 8, workflow_id: 7, node_key: 'voice', config: {} });
    return { socket, session: sessions[0] };
}

test('mulaw16k: negotiated per connection, encoded out, decoded in', async () => {
    const { socket, session } = await realtimeSession();

    const ready = session.start({ audioFormat: 'mulaw16k' });
    assert.deepEqual(socket.lastSent(), { type: 'realtime_audio_start', run_id: 8, node_key: 'voice', audio_format: 'mulaw16k' });

    // Held until the server settles the format (it decodes mu-law right after start).
    const sentBefore = socket.sent.length;
    session.sendAudio(new Int16Array([100, 200, 300, 400]));
    assert.equal(socket.sent.length, sentBefore);

    socket.receive({ type: 'realtime_ready', run_id: 8, node_key: 'voice', audio_format: 'mulaw16k' });
    await ready;
    assert.equal(session.audioFormat, 'mulaw16k');
    // The held 4 samples: 3 encode to 2 bytes, 1 is carried over.
    assert.ok(socket.lastSent() instanceof Uint8Array);
    assert.equal(socket.lastSent().length, 2);
    session.sendAudio(new Int16Array([500, 600]));
    assert.equal(socket.lastSent().length, 2, 'carried sample + 2 new = 3 samples -> 2 bytes');

    const audio = [];
    session.on('audio', (chunk) => audio.push(chunk));
    const mulaw = encodeMulaw16k(new Int16Array([0, 1000, 1000, -2000, -2000, -2000]));
    socket.receive({
        type: 'node_data', run_id: 8, workflow_id: 7, node_key: 'voice', node_type: 'realtime_speech',
        stream: 'audio', audio_format: 'mulaw', sample_rate: 16000, payload_b64: bytesToBase64(mulaw),
    });
    assert.equal(audio[0].sampleRate, 24000);
    assert.equal(audio[0].data.length, 6 * 2, '4 mu-law bytes -> 6 PCM16 samples at 24 kHz');
});

test('audio goes as text through the relay, which drops binary messages', async () => {
    for (const audioFormat of ['pcm16', 'mulaw16k']) {
        const { socket, session } = await realtimeSession(URL_);
        const ready = session.start({ audioFormat });
        socket.receive({ type: 'realtime_ready', run_id: 8, node_key: 'voice', audio_format: audioFormat });
        await ready;
        const samples = new Int16Array([1, -1, 300]);
        session.sendAudio(samples);
        const bytes = audioFormat === 'pcm16' ? new Uint8Array(samples.buffer) : encodeMulaw16k(samples);
        assert.deepEqual(socket.lastSent(), { type: 'realtime_audio_chunk', run_id: 8, node_key: 'voice', audio_b64: bytesToBase64(bytes) });
    }
    // Any other address takes binary.
    const { socket, session } = await realtimeSession('http://localhost:8080/api/wf-external/pub123');
    const ready = session.start();
    socket.receive({ type: 'realtime_ready', run_id: 8, node_key: 'voice', audio_format: 'pcm16' });
    await ready;
    session.sendAudio(new Int16Array([1]));
    assert.ok(socket.lastSent() instanceof Uint8Array);
});

test('mulaw16k falls back to pcm16 when the server does not support it', async () => {
    const { socket, session } = await realtimeSession();
    const ready = session.start({ audioFormat: 'mulaw16k' });
    socket.receive({ type: 'realtime_ready', run_id: 8, node_key: 'voice', audio_format: 'pcm16' });
    await ready;
    assert.equal(session.audioFormat, 'pcm16');
    session.sendAudio(new Int16Array([1, -1]));
    assert.equal(socket.lastSent().length, 4, 'raw PCM16 bytes');
    assert.throws(() => (session._readyPromise = null, session.start({ audioFormat: 'opus' })), /Unknown realtime audio format/);
});

test('mulaw16k helpers round-trip', () => {
    const pcm = Int16Array.from({ length: 300 }, (_, i) => Math.round(9000 * Math.sin(i / 5)));
    const encoded = encodeMulaw16k(pcm);
    assert.equal(encoded.length, 200);
    const decoded = decodeMulaw16k(encoded);
    assert.equal(decoded.length, 300);
    assert.equal(encodeMulaw16k(new Int16Array([0, 0, 0]))[0], 0xff);
});

test('triggerWebhook posts JSON and maps the response', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 202, json: async () => ({ status: 'accepted', run_id: 3, workflow_id: 7 }) };
    };
    const result = await triggerWebhook('https://example.eolas.cloud/api/webhook/abc', { city: 'Cork' }, { fetch });
    assert.deepEqual(result, { status: 'accepted', runId: 3, workflowId: 7 });
    assert.equal(calls[0].init.body, '{"city":"Cork"}');
});

test('triggerWebhook signs the exact body with signingSecret', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push(init);
        return { ok: true, status: 202, json: async () => ({ status: 'accepted', run_id: 1, workflow_id: 2 }) };
    };
    await triggerWebhook('https://api.eolas.cloud/api/webhook/abc', { orderId: 1042 }, { fetch, signingSecret: 'whsec' });
    const header = calls[0].headers['X-Eolas-Signature'];
    const [, t, v1] = header.match(/^t=(\d+),v1=([0-9a-f]{64})$/);
    assert.equal(v1, createHmac('sha256', 'whsec').update(`${t}.${calls[0].body}`).digest('hex'));
    assert.ok(Math.abs(Number(t) - Date.now() / 1000) < 5);
    const bytes = new TextEncoder().encode('xx{"a":1}');
    assert.equal(await signWebhookBody('k', bytes.subarray(2), { now: 1000_000 }), await signWebhookBody('k', '{"a":1}', { now: 1000_000 }));
});

test('triggerWebhook errors carry the HTTP status', async () => {
    const fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: 'This webhook reached its daily run limit' }) });
    await assert.rejects(triggerWebhook('https://api.eolas.cloud/api/webhook/abc', {}, { fetch }),
        (error) => error.status === 429 && /daily run limit/.test(error.message));
});

test('createAccessToken refuses lifetimes the server would reject', async () => {
    await assert.rejects(createAccessToken('pub', 's', { ttlSeconds: MAX_TOKEN_TTL_SECONDS + 1 }), /ttlSeconds/);
    await assert.rejects(createAccessToken('pub', 's', { ttlSeconds: 0 }), /ttlSeconds/);
    assert.ok(await createAccessToken('pub', 's', { ttlSeconds: MAX_TOKEN_TTL_SECONDS }));
});

test('helpers', () => {
    assert.deepEqual(parseWorkflowUrl('wss://h.example/eolas/api/wf-external/tok'), { baseUrl: 'wss://h.example/eolas', publicToken: 'tok' });
    assert.throws(() => parseWorkflowUrl('https://h.example/other'), /wf-external/);
    assert.deepEqual([...base64ToBytes(bytesToBase64(new Uint8Array([0, 255, 7])))], [0, 255, 7]);
    assert.deepEqual([...floatTo16BitPcm([1, -1, 0])], [32767, -32768, 0]);
});
