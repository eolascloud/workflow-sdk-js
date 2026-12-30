# @eolas.cloud/workflow-sdk

Run [Eolas Cloud](https://eolas.cloud) workflows from your own JavaScript app: a website, a Node.js service, a kiosk or a bot. Start runs, follow each step live, stream the agent's text, answer Human Input steps, send audio for transcription, hold realtime voice conversations and trigger webhooks.

- No dependencies, ES module, TypeScript types included
- Browsers and Node.js 22+ (Node.js 20 works if you pass `WebSocket` from the [`ws`](https://www.npmjs.com/package/ws) package)

📖 **Full guide: [eolas.cloud/docs/live-connections](https://eolas.cloud/docs/live-connections)**

## Install

```bash
npm install @eolas.cloud/workflow-sdk
```

No build step? Import it straight from eolas.cloud in the browser:

```html
<script type="module">
  import { EolasWorkflowClient } from 'https://eolas.cloud/sdk/workflow-sdk.js';
</script>
```

## 1. Connect a workflow

1. In the Eolas Cloud app, add a **Workflow SDK** node to the workflow. It needs no edges.
2. Open the node and press **Generate Keys**. You get a URL (`wss://api.eolas.cloud/api/wf-external/<public token>`) and a **secret**. The secret is shown once: keep it on your server.
3. Optionally restrict which origins and IP addresses may connect.

See [Turning it on](https://eolas.cloud/docs/live-connections#turning-it-on). No Eolas Cloud account yet? [Create your first workflow](https://eolas.cloud/docs/getting-started).

## 2. Run a workflow and get the result

```js
import { EolasWorkflowClient } from '@eolas.cloud/workflow-sdk';

const client = new EolasWorkflowClient({
  url: 'wss://api.eolas.cloud/api/wf-external/PUBLIC_TOKEN',
  secret: process.env.EOLAS_WORKFLOW_SECRET, // server-side only
});

const info = await client.connect();          // { workflowId, title, inputSchema }
const result = await client.runAndWait({ city: 'Dublin' });

console.log(result.status);       // 'completed' | 'failed' | 'cancelled'
console.log(result.finalOutput);  // the last step's output
console.log(result.outputs);      // { node_key: output, ... }
client.close();
```

Inputs map to the workflow's inputs (`{{input.city}}`). See [Variables](https://eolas.cloud/docs/variables).

## 3. Watch progress and answer questions

```js
const run = await client.run({ topic: 'solar panels' });

run.on('node', ({ key, status, output }) => console.log(key, status));
run.on('text', ({ nodeKey, delta }) => process.stdout.write(delta));   // streamed agent text

// Human Input and file request steps pause the run until you answer.
run.on('input', ({ nodeKey, message, fields }) => {
  run.resume(nodeKey, { decision: 'yes' });   // field keys from `fields`
});

// Speech to Text steps: send recorded audio, Eolas Cloud transcribes it.
run.on('stt', ({ nodeKey }) => run.sendSttAudio(nodeKey, webmBytes, 'audio/webm'));

const { status, finalOutput } = await run.done;
```

`run.cancel()` stops a run. `client.on('run', run => …)` also reports runs started elsewhere (the app, a schedule, a webhook), which is handy for dashboards.

### Run events

| Event | Payload |
|-------|---------|
| `node` | `{ key, status: running/completed/failed/skipped/paused, output?, error? }` |
| `input` | `{ nodeKey, message, fields, type: 'human' \| 'files_upload', requiredFiles }` |
| `stt` / `sttResult` | `{ nodeKey, autoRecord }` / `{ nodeKey, text }` |
| `tts` | `{ nodeKey, text, autoPlay, requireConfirmation }` |
| `text` | `{ nodeKey, delta }`: streamed agent output |
| `file` | `{ nodeKey, filename, mimeType, base64 }`: File Preview steps |
| `realtime` | `RealtimeSession`: a Realtime Speech step started |
| `paused` / `resumed` | the workflow was paused from the editor |
| `finished` | `{ runId, status, outputs, finalOutput, error }` (same as `await run.done`) |
| `event` | every raw protocol message |

## 4. Browsers: never ship the secret

Each connection needs a one-time access token signed with the secret (valid for 60 seconds by default, at most 1 hour, usable once). Sign it on your server and give the browser only the token:

```js
// Your server (Node.js / Express)
import { createAccessToken } from '@eolas.cloud/workflow-sdk';

app.get('/eolas-token', requireLogin, async (req, res) => {
  res.json({ token: await createAccessToken(PUBLIC_TOKEN, process.env.EOLAS_WORKFLOW_SECRET, { scope: 'own' }) });
});
```

```js
// The browser
import { EolasWorkflowClient } from '@eolas.cloud/workflow-sdk';

const client = new EolasWorkflowClient({
  url: 'wss://api.eolas.cloud/api/wf-external/PUBLIC_TOKEN',
  getAccessToken: async () => (await fetch('/eolas-token').then(r => r.json())).token,
});
```

`getAccessToken` is called for every connection and reconnection. A static `accessToken` works for exactly one connection.

**Sign with `scope: 'own'` for people who use your page.** Each person then sees and controls only the runs they start. Without it a connection receives the events of every run of the workflow. Leave the scope out only for your own dashboards. See [Security](https://eolas.cloud/docs/live-connections#in-the-browser-never-ship-the-secret).

**For visitors who aren't signed in**, an `own` token still lets them start any number of runs and see every step's output. Let your server choose the inputs instead, and give the visitor access to that one run:

```js
// Your server
import { visitorAccess } from '@eolas.cloud/workflow-sdk';

app.post('/start-chat', rateLimit, async (req, res) => {
  res.json(await visitorAccess(process.env.EOLAS_WORKFLOW_URL, process.env.EOLAS_WORKFLOW_SECRET, { language: 'en' }));
});
```

```js
// The browser
const { url, token, inputs } = await fetch('/start-chat', { method: 'POST' }).then(r => r.json());
const client = new EolasWorkflowClient({ url, accessToken: token, reconnect: false }); // the token works once
await client.connect();
const run = await client.run(inputs);
```

The visitor can't read or change the inputs, start another run, or see prompts and step outputs. They have 5 minutes to connect, unless you pass another `ttlSeconds`. Every run uses your credits, so limit how often one person can ask for this. See [Public pages](https://eolas.cloud/docs/live-connections#public-pages-one-run-per-visitor).

## 5. Realtime voice

When a run reaches a **Realtime Speech** step you get a `RealtimeSession`. Audio in both directions is **24 kHz mono 16-bit PCM**.

```js
import { floatTo16BitPcm, pcm16ToFloat } from '@eolas.cloud/workflow-sdk';

run.on('realtime', async (session) => {
  await session.start();                        // audio frames now go to this session

  // microphone → session (resample to 24 kHz first)
  onMicFrame((float32At24k) => session.sendAudio(floatTo16BitPcm(float32At24k)));
  onUserStoppedTalking(() => session.commit()); // the model answers the committed turn

  // model → speaker
  session.on('audio', ({ data, sampleRate }) => play(pcm16ToFloat(data), sampleRate));
  session.on('transcript', ({ speaker, text }) => render(speaker, text));
  session.on('speechStarted', stopPlayback);    // the user started talking (barge-in)
  session.on('end', ({ transcript }) => console.log('call ended'));
});
```

On slow links, ask for compact audio: `await session.start({ audioFormat: 'mulaw16k' })` (16 kHz G.711 mu-law, a third of the data). Keep sending and playing 24 kHz PCM16; the SDK converts for you. `session.audioFormat` says what was agreed.

| Method | Effect |
|--------|--------|
| `start({ audioFormat? })` | bind this connection; resolves when the session is ready |
| `sendAudio(pcm)` | base64 string, `ArrayBuffer` or typed array of PCM16 |
| `commit()` / `clear()` | end the user's turn / discard uncommitted audio |
| `sendText(text)` | a typed message instead of audio |
| `interrupt(playedMs?)` | stop the current reply |
| `end()` | hang up; the workflow continues with the transcript as the step's output |

Session events: `ready`, `audio`, `transcript`, `speechStarted`, `responseStarted`, `responseEnded`, `tool`, `timeout`, `end`. See [Voice](https://eolas.cloud/docs/voice#realtime-speech).

## 6. Webhooks

Start a run with one HTTP call, without a live connection. In the app, open the workflow, choose **Edit** and press **Generate Webhook URL**.

```js
import { triggerWebhook } from '@eolas.cloud/workflow-sdk';

const { runId } = await triggerWebhook(`https://api.eolas.cloud/api/webhook/${process.env.EOLAS_WEBHOOK_TOKEN}`, {
  orderId: 1042, total: 89.5,
});
```

With **signed requests** on (Eolas Cloud format), pass the signing secret and the SDK adds the `X-Eolas-Signature` header:

```js
await triggerWebhook(webhookUrl, { orderId: 1042 }, { signingSecret: process.env.EOLAS_WEBHOOK_SECRET });
```

A failed call throws an `Error` with the server's message and `error.status`: `401` bad signature, `402` out of credits, `429` rate or daily limit reached.

The webhook URL is a password: call it from your server, not a public page. See [Webhooks](https://eolas.cloud/docs/webhooks) and [Signed requests](https://eolas.cloud/docs/webhooks#signed-requests).

## API

| Export | Description |
|--------|-------------|
| `new EolasWorkflowClient(options)` | `url` (or `baseUrl` + `publicToken`); `secret` \| `getAccessToken` \| `accessToken`; `WebSocket`; `reconnect` (default `true`); `reconnectDelayMs` |
| `client.connect()` | → `{ workflowId, title, inputSchema }` |
| `client.run(inputs, { timeoutMs })` | → `WorkflowRun` once accepted |
| `client.runAndWait(inputs)` | → `{ runId, status, outputs, finalOutput, error }` |
| `client.send(message)` | send a raw protocol message |
| `client.close()` | disconnect without reconnecting |
| client events | `open`, `close`, `error`, `run`, `event` |
| `createAccessToken(publicToken, secret, { ttlSeconds, scope })` | signed one-time token (`ttlSeconds` 1–3600); `scope: 'own'` limits it to the runs the connection starts |
| `visitorAccess(url, secret, inputs, { ttlSeconds })` | → `{ url, token, inputs }` for one run by a visitor (`ttlSeconds` 300 by default). Server-side only |
| `triggerWebhook(url, inputs, { method, fetch, headers, signingSecret })` | → `{ status, runId, workflowId }` |
| `signWebhookBody(signingSecret, body)` | the `X-Eolas-Signature` header value, if you send requests yourself |
| `parseWorkflowUrl`, `bytesToBase64`, `base64ToBytes`, `floatTo16BitPcm`, `pcm16ToFloat` | helpers |
| `encodeMulaw16k`, `decodeMulaw16k`, `REALTIME_AUDIO_FORMATS` | compact realtime audio |

There are also SDKs for [Flutter and Dart](https://github.com/eolascloud/workflow-sdk-flutter), [PHP](https://github.com/eolascloud/workflow-sdk-php), [Rust](https://github.com/eolascloud/workflow-sdk-rust) and the [ESP32](https://github.com/eolascloud/workflow-sdk-esp32). For any other language, see [Without the SDK](https://eolas.cloud/docs/live-connections#without-the-sdk) for the protocol.

## Links

- [Live connections](https://eolas.cloud/docs/live-connections)
- [SDKs](https://eolas.cloud/docs/sdks)
- [Webhooks](https://eolas.cloud/docs/webhooks)
- [Security & privacy](https://eolas.cloud/docs/security)
- [All documentation](https://eolas.cloud/docs/)
- [Support](https://eolas.cloud/support)

## License

MIT
