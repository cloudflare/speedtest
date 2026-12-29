import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import SpeedTest from '../../src';

const TARGETS = [0, 1, 2, 3].map(i => `https://t${i}.example.com`);

const perfEntry = (name: string, start: number) => ({
  name,
  startTime: start,
  requestStart: start + 10,
  responseStart: start + 20,
  responseEnd: start + 30,
  transferSize: 1000,
  connectStart: 0,
  connectEnd: 0,
  secureConnectionStart: 0,
  nextHopProtocol: 'h2'
});

describe('SpeedTest target selection', () => {
  let requests: URL[];
  // Loaded-latency pings sent while a parallel batch was in flight
  let parallelPings: URL[];
  // How requests to an origin fail, when they do
  let failures: Record<string, 'network' | 'body' | number>;
  // Origins whose loaded-latency pings get no response
  let pingFailures: Set<string>;

  beforeEach(() => {
    requests = [];
    parallelPings = [];
    failures = {};
    pingFailures = new Set();
    let batchesInFlight = 0;
    const entries: ReturnType<typeof perfEntry>[] = [];
    vi.stubGlobal('window', {
      location: { origin: 'https://speed.example.com' }
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const parsed = new URL(url);
        const start = Date.now();
        requests.push(parsed);
        if (
          parsed.searchParams.get('during') === 'download' &&
          pingFailures.has(parsed.origin)
        ) {
          throw new TypeError('Failed to fetch');
        }
        const failure = failures[parsed.origin];
        if (failure === 'network') throw new TypeError('Failed to fetch');
        if (failure === 'body') {
          // Headers arrive, then the body stream fails
          return new Response(
            new ReadableStream({
              start: controller => controller.error(new TypeError('reset'))
            })
          );
        }
        if (failure) return new Response('', { status: failure });
        if (
          parsed.searchParams.get('during') === 'download' &&
          batchesInFlight
        ) {
          parallelPings.push(parsed);
        }
        // Parallel batches stay in flight long enough for loaded-latency pings
        if (parsed.searchParams.has('req')) {
          batchesInFlight += 1;
          await new Promise(resolve => setTimeout(resolve, 30));
          batchesInFlight -= 1;
        }
        entries.push(perfEntry(url, start));
        return new Response('');
      })
    );
    vi.stubGlobal('performance', {
      now: () => Date.now(),
      getEntriesByName: (name: string) =>
        entries.filter(entry => entry.name === name),
      clearResourceTimings: () => {},
      setResourceTimingBufferSize: () => {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const run = (
    measurementTargets = TARGETS,
    extraMeasurements: { type: 'upload'; bytes: number; count: number }[] = []
  ) => {
    const engine = new SpeedTest({
      autoStart: false,
      logAimApiUrl: null,
      measurementTargets,
      measureUploadLoadedLatency: false,
      loadedLatencyThrottle: 1,
      bandwidthFinishRequestDuration: 0,
      measurements: [
        { type: 'latency', numPackets: 4 },
        { type: 'download', bytes: 1e5, count: 4, bypassMinDuration: true },
        { type: 'download', bytes: 1e6, count: 2, parallel: 4 },
        ...extraMeasurements
      ]
    });
    return new Promise<void>(resolve => {
      engine.onError = () => {};
      engine.onFinish = () => resolve();
      engine.play();
    });
  };

  const origins = (filter: (url: URL) => boolean) =>
    new Set(requests.filter(filter).map(url => url.origin));

  it('keeps latency and sequential steps on one target each', async () => {
    await run();

    const idle = origins(url => url.searchParams.get('during') === 'idle');
    const sequential = origins(
      url => url.searchParams.get('bytes') === '100000'
    );
    expect(idle.size).toBe(1);
    expect(sequential.size).toBe(1);
  });

  it('spreads each parallel batch across every target', async () => {
    await run();

    const batches = requests.filter(url => url.searchParams.has('req'));
    expect(batches).toHaveLength(8);
    for (let i = 0; i < batches.length; i += 4) {
      expect(new Set(batches.slice(i, i + 4).map(url => url.origin))).toEqual(
        new Set(TARGETS)
      );
    }
  });

  it('keeps the loaded-latency pings of a parallel step on one target', async () => {
    await run();

    expect(parallelPings.length).toBeGreaterThan(0);
    expect(new Set(parallelPings.map(url => url.origin)).size).toBe(1);
  });

  const requestsTo = (origin: string) =>
    requests.filter(url => url.origin === origin).length;

  it('drops a target that gets no response for the rest of the run', async () => {
    failures[TARGETS[2]] = 'network';
    await run();

    // A transfer and its first ping can reach it together, before either fails
    expect(requestsTo(TARGETS[2])).toBeLessThanOrEqual(2);
    const lastBatch = requests.filter(url => url.searchParams.has('req'));
    expect(lastBatch.slice(-4).map(url => url.origin)).not.toContain(
      TARGETS[2]
    );
  });

  it('keeps a target that answers with an HTTP error', async () => {
    failures[TARGETS[2]] = 503;
    await run();

    expect(requestsTo(TARGETS[2])).toBeGreaterThan(1);
  });

  it('keeps sending requests to a single unreachable target', async () => {
    failures[TARGETS[0]] = 'network';
    await run([TARGETS[0]]);

    // Every latency, sequential and parallel request is still sent
    expect(requestsTo(TARGETS[0])).toBeGreaterThanOrEqual(4 + 4 + 8);
  });

  it('ends the test when every target is unreachable', async () => {
    TARGETS.forEach(target => (failures[target] = 'network'));
    const engine = new SpeedTest({
      autoStart: false,
      logAimApiUrl: null,
      measurementTargets: TARGETS,
      measurements: [{ type: 'latency', numPackets: 10 }]
    });
    const errors: string[] = [];
    engine.onError = message => errors.push(message);
    const results = await new Promise<SpeedTest['results']>(resolve => {
      engine.onFinish = resolve;
      engine.play();
    });

    expect(requests).toHaveLength(TARGETS.length);
    expect(errors.at(-1)).toBe('All measurement targets are unreachable');
    expect(results.raw.error).toBe('All measurement targets are unreachable');
  });

  it('drops a target that fails on a loaded-latency ping', async () => {
    pingFailures.add(TARGETS[0]);
    // Every step starts on the first live target
    vi.spyOn(Math, 'random').mockReturnValue(0);
    // Many sequential upload steps, so a kept target would come up again
    const uploads = Array.from({ length: 20 }, (_, i) => ({
      type: 'upload' as const,
      bytes: 1e3 + i,
      count: 1
    }));
    await run(TARGETS, uploads);

    const firstPing = requests.findIndex(
      url => url.searchParams.get('during') === 'download'
    );
    expect(requests[firstPing].origin).toBe(TARGETS[0]);
    const laterUploads = requests.filter(
      (url, i) => i > firstPing && url.pathname === '/__up'
    );
    expect(laterUploads.length).toBeGreaterThan(0);
    expect(laterUploads.map(url => url.origin)).not.toContain(TARGETS[0]);
  });

  it('keeps a target whose response fails after it arrived', async () => {
    failures[TARGETS[2]] = 'body';
    await run();

    const batches = requests.filter(url => url.searchParams.has('req'));
    expect(batches.slice(-4).map(url => url.origin)).toContain(TARGETS[2]);
  });
});
