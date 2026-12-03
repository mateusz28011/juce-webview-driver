import {
  BridgeOpError,
  connect,
  expect,
  parseLayerTree,
  type BridgeErrorCode,
  type LayerBounds,
  type AriaNode,
  type Capabilities,
  type NetworkEventData,
  type Page,
  type RenderPerfResult,
  type EvaluateAsyncOptions,
  type FetchResourceOptions,
  type ResourceBodyType,
  type ClickOptions,
  type DblclickOptions,
  type Position,
} from 'juce-webview-driver';
import {
  CLIENT_PROTOCOL_VERSION,
  DEFAULT_PORT,
  clientVersion,
  loadDiscovery,
  waitForInstance,
  type BridgeCapabilities,
  type InstanceRecord,
  type InstanceSelector,
} from 'juce-webview-driver/shared';

async function exercisePublicTypes(page: Page): Promise<void> {
  const bpm = await page.backend<number>('getBpm');
  const state = await page.evaluate<{ playing: boolean }>('window.transportState');
  const settled = await page.pollStable<number>('window.bpm');
  const response = await page.waitForResponse<NetworkEventData>('/api/save');
  const tree: AriaNode | AriaNode[] = await page.ariaSnapshot();
  const perf: RenderPerfResult = await page.measureRenderPerf({ durationMs: 1000 });

  await page.getByTestId('bpm').fill(bpm, { enter: true });
  await page.locator('.knob').drag({ dy: -40, pointer: true });
  await expect(page.locator('text=Saved')).toBeVisible({ timeout: 1000 });
  await expect.poll(() => page.backend<number>('getBpm')).toBeGreaterThan(0);
  page.on('net', (event) => void event.data);

  // Capabilities is the shared handshake shape; page.caps is null when the host
  // could not answer it, so consumers must narrow before reading a field.
  const caps: Capabilities = await page.capabilities();
  const negotiated: BridgeCapabilities | null = page.caps;
  const hostModule: string = negotiated?.moduleVersion ?? 'unknown';

  // Large reads, frame capture, and the layer census.
  const big: string = await page.readBig('JSON.stringify(window.state)', { chunk: 16000, timeoutMs: 5000 });
  const stream = await page.captureStream({ fps: 30, durationMs: 500, clip: { x: 0, y: 0, w: 100, h: 50 } });
  const firstFrame: { path: string; t: number; w: number; h: number } | undefined = stream.frames[0];
  const frameCount: number = stream.count;
  const layers: LayerBounds[] = parseLayerTree(await page.layerTree());

  // Structured op errors: branch on the machine-readable code.
  try { await page.screenshot(); } catch (e) {
    if (e instanceof BridgeOpError) {
      const code: BridgeErrorCode | string = e.code;
      const details: Record<string, unknown> | undefined = e.details;
      void [code, details];
    }
  }

  void [state, settled, response, tree, perf, caps.ops, hostModule, big, stream.dir, firstFrame, frameCount, layers,
       CLIENT_PROTOCOL_VERSION, clientVersion(), parseLayerTree(''), DEFAULT_PORT, loadDiscovery()];
}

void connect({ activate: 'My App' }).then(exercisePublicTypes);

// Instance selection: pick one running bridge, then connect to exactly that one.
async function selectInstance(): Promise<void> {
  const rec: InstanceRecord = await waitForInstance({ label: /Synth/, startedAfter: Date.now() - 1000 }, { timeout: 5000, signal: AbortSignal.timeout(6000) });
  const port: number = rec.port;
  const byRecord: Page = await connect({ instance: rec, activateHost: true });
  const bySelector: Page = await connect({ instance: { pid: 123 } satisfies InstanceSelector, instanceTimeout: 2000 });
  const pid: number | undefined = byRecord.caps?.pid;
  const raised: boolean = await bySelector.activate();
  void [port, pid, raised];
}
void selectInstance;

// Promise-valued evaluation and ResourceProvider reads.
async function asyncReads(page: Page): Promise<void> {
  const n: number = await page.evaluateAsync<number>('Promise.resolve(1)', { timeout: 2000 });
  const text: string = await page.fetchResource('state.txt');
  const json: { rows: number } = await page.fetchResource<{ rows: number }>('state.json', { as: 'json', baseUrl: 'http://127.0.0.1:5173/' });
  const bytes: Uint8Array = await page.fetchResource('meter.bin', { as: 'bytes', timeout: 5000 });
  // Options built elsewhere, typed as the documented FetchResourceOptions.
  const fetchOpts: FetchResourceOptions = { as: bytes.length ? 'json' : 'text', timeout: 5000 };
  const body: unknown = await page.fetchResource('state.json', fetchOpts);
  const opts: FetchResourceOptions = { as: 'text' };
  const asyncOpts: EvaluateAsyncOptions = { timeout: 1 };
  const kind: ResourceBodyType = 'bytes';
  void [n, text, json, bytes, opts, asyncOpts, kind];
}
void asyncReads;

// Pointer options: a point in the element's bounding box, and the right button.
async function pointerOptions(page: Page): Promise<void> {
  const at: Position = { x: 4, y: 8 };
  const right: ClickOptions = { button: 'right', position: at, timeout: 1000 };
  await page.locator('.row').click(right);
  await page.locator('.row').click({ button: 'left', force: true });
  const twice: DblclickOptions = { position: at };
  await page.locator('.cell').dblclick(twice);
}
void pointerOptions;
