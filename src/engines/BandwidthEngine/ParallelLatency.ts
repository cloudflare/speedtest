import BandwidthEngine from './BandwidthEngine';
import type {
  BandwidthMeasurement,
  BandwidthEngineOptions,
  BandwidthTimingResult
} from './BandwidthEngine';

export interface ParallelLatencyOptions extends BandwidthEngineOptions {
  measureParallelLatency?: boolean;
  parallelLatencyThrottleMs?: number;
  /**
   * URLs for the latency pings, in order of preference, when not the download
   * URLs. Pings stick to the first one that responds.
   */
  latencyApiUrl?: string | string[];
}

/**
 * Extends BandwidthEngine to measure latency in parallel during bandwidth tests.
 * Runs a lightweight side-channel engine that sends zero-byte requests at a
 * configurable interval, collecting round-trip times while the main engine
 * saturates the connection with download or upload traffic.
 */
class BandwidthWithParallelLatencyEngine extends BandwidthEngine {
  constructor(
    measurements: BandwidthMeasurement[],
    {
      measureParallelLatency = false,
      parallelLatencyThrottleMs = 100,
      latencyApiUrl,
      downloadApiUrl,
      uploadApiUrl,
      estimatedServerTime = 0,
      serverTimeDelta = 0,
      authorization = null,
      ...ptProps
    }: ParallelLatencyOptions = {}
  ) {
    super(measurements, {
      downloadApiUrl,
      uploadApiUrl,
      estimatedServerTime,
      serverTimeDelta,
      authorization,
      ...ptProps
    });

    if (measureParallelLatency) {
      this.#latencyEngine = new BandwidthEngine(
        [
          {
            dir: 'down',
            bytes: 0,
            count: Infinity,
            bypassMinDuration: true
          }
        ],
        {
          downloadApiUrl: latencyApiUrl ?? downloadApiUrl,
          uploadApiUrl,
          estimatedServerTime,
          serverTimeDelta,
          authorization,
          throttleMs: parallelLatencyThrottleMs,
          rotateApiUrls: latencyApiUrl === undefined
        }
      );
      this.#latencyEngine.qsParams = {
        during: `${measurements[0].dir}load`
      };

      super.onRunningChange = this.#setLatencyRunning;
    }
  }

  // Public attributes
  get latencyResults() {
    // read access to latency results
    return this.#latencyEngine && this.#latencyEngine.results.down[0].timings;
  }

  // callback invoked when a new parallel latency result arrives
  set onParallelLatencyResult(f: (res: BandwidthTimingResult) => void) {
    this.#latencyEngine &&
      (this.#latencyEngine.onMeasurementResult = (res: BandwidthTimingResult) =>
        f(res));
  }

  // Called when a parallel latency request fails; both engines keep measuring
  set onParallelLatencyError(f: (error: string, status?: number) => void) {
    this.#latencyEngine && (this.#latencyEngine.onConnectionError = f);
  }

  // Overridden attributes
  get fetchOptions(): RequestInit {
    return super.fetchOptions;
  }
  set fetchOptions(fetchOptions: RequestInit) {
    super.fetchOptions = fetchOptions;
    this.#latencyEngine && (this.#latencyEngine.fetchOptions = fetchOptions);
  }

  set onUnreachableUrl(f: (url: string) => void) {
    super.onUnreachableUrl = f;
    this.#latencyEngine && (this.#latencyEngine.onUnreachableUrl = f);
  }

  get abortRequestDuration(): number {
    return super.abortRequestDuration;
  }
  set abortRequestDuration(abortRequestDuration: number) {
    super.abortRequestDuration = abortRequestDuration;
    this.#latencyEngine &&
      (this.#latencyEngine.abortRequestDuration = abortRequestDuration);
  }

  set onFatalError(onFatalError: (error: string) => void) {
    super.onFatalError = onFatalError;
    this.#latencyEngine &&
      (this.#latencyEngine.onFatalError = (error: string) => {
        this.pause();
        onFatalError(error);
      });
  }

  set onRunningChange(onRunningChange: (running: boolean) => void) {
    super.onRunningChange = (running: boolean) => {
      this.#setLatencyRunning(running);
      onRunningChange(running);
    };
  }

  // Internal state
  #latencyEngine: BandwidthEngine | undefined;
  #latencyTimeout: ReturnType<typeof setTimeout> | undefined;

  // Internal methods
  #setLatencyRunning = (running: boolean): void => {
    if (this.#latencyEngine) {
      if (!running) {
        clearTimeout(this.#latencyTimeout);
        this.#latencyEngine.pause();
      } else {
        // slight delay in starting latency measurements
        this.#latencyTimeout = setTimeout(
          () => this.#latencyEngine!.play(),
          20
        );
      }
    }
  };
}

export default BandwidthWithParallelLatencyEngine;
