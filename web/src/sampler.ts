// Metropolis chains on the GPU (metropolis.wgsl): one chain per lane, two dispatches in flight,
// each resized toward TARGET_MS of GPU time. The counters are those of the Metal sampler, so the
// metrics compare directly with buddha-metal's.
const THREADS = 32768;
const TARGET_MS = 25;
const MIN_STEPS = 16;
const MAX_STEPS = 1 << 14; // orbit steps per lane per dispatch, as the Metal browser sampler ran
const IN_FLIGHT = 2;
const CHAIN_BYTES = 104; // Chain in metropolis.wgsl

// data/exclusion.map on the GPU (see exclusion.ts).
export interface ExclusionMap {
  size: number;
  cells: GPUBuffer;
  boundary: GPUBuffer; // indices of cells along the boundary of the set
  boundaryCount: number;
}
const COUNTERS = [
  "seeds",
  "proposals",
  "accepted",
  "chains",
  "escaped",
  "increments",
  "iterations",
  "redraw",
  "solve",
] as const;
// Counters, then the two timestamps at an 8-byte aligned offset.
const COUNTER_BYTES = COUNTERS.length * 4;
const TIMESTAMP_OFFSET = Math.ceil(COUNTER_BYTES / 8) * 8;

export interface SamplerSettings {
  width: number;
  height: number;
  cre: number;
  cim: number;
  scale: number; // pixels per complex unit
  lowr: number;
  highr: number;
  lowg: number;
  highg: number;
  lowb: number;
  highb: number;
  radius: number; // percent of the view's shorter side
  exponent_l: number;
  exponent_c: number;
  chain_scale: number;
  seeding: number; // 0: random walk, 1: uniform, 2: Newton
  sampler: number; // 0: Metropolis, 1: naive
}

// Sums of buddha_kernel::totals over the render, plus batch count and GPU time.
export type Metrics = Record<(typeof COUNTERS)[number], number> & {
  batches: number;
  gpuSeconds: number;
};

// Whether to also draw each orbit point at its mirror image across the real axis, which adds points
// for free where it applies (most of them through the display, see mirrorAxis). Naive samples cover
// c and conj(c) alike, so it always does.
// Metropolis chains follow orbits that reach the window, whose mirror images land in the window
// only if it crosses the real axis; elsewhere the extra test costs about 10%.
function mirrorHelps(s: SamplerSettings) {
  const halfWidth = s.width / 2 / s.scale;
  return s.sampler === 1 || (s.cim - halfWidth < 0 && s.cim + halfWidth > 0);
}

// The |z|^2 at which orbits stop: the native kernel's 8, raised to the farthest corner of the view
// when that lies outside |z| = sqrt(8). Past |z| = 2 orbits diverge, so this costs a step or two
// when zoomed out and nothing once the view is inside the circle.
function escapeNorm(minre: number, minim: number, s: SamplerSettings) {
  const re = Math.max(Math.abs(minre), Math.abs(minre + s.height / s.scale));
  const im = Math.max(Math.abs(minim), Math.abs(minim + s.width / s.scale));
  return Math.max(8, re * re + im * im);
}

export class Sampler {
  onBatch: () => void = () => {};
  onError: (error: unknown) => void = () => {};
  metrics!: Metrics;
  running = false;

  private device: GPUDevice;
  private layout: GPUBindGroupLayout;
  private beginPipeline: GPUComputePipeline;
  private metropolisPipeline: GPUComputePipeline;
  private params: GPUBuffer;
  private chains: GPUBuffer;
  private stats: GPUBuffer;
  private querySet?: GPUQuerySet;
  private resolve?: GPUBuffer;
  private readbacks: GPUBuffer[] = [];
  private histogram?: GPUBuffer;
  private group?: GPUBindGroup;
  private settings?: SamplerSettings;
  // With mirroring, twice the column of the real axis: the display adds column mirrorAxis - 1 - x
  // to column x where both are in the view. 0 without mirroring or with the axis left of the view.
  mirrorAxis = 0;
  private steps = 256;
  private inFlight = 0;
  private generation = 0;
  private lastDone = 0;
  private elapsedBefore = 0;
  private resumedAt = 0;

  private exclusion: ExclusionMap;

  constructor(
    device: GPUDevice,
    module: GPUShaderModule,
    exclusion: ExclusionMap,
    timestamps: boolean
  ) {
    this.device = device;
    this.exclusion = exclusion;
    this.layout = device.createBindGroupLayout({
      entries: [0, 1, 2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: {
          type: binding === 0 ? "uniform" : binding >= 4 ? "read-only-storage" : "storage",
        },
      })),
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    this.beginPipeline = device.createComputePipeline({
      layout,
      compute: { module, entryPoint: "begin" },
    });
    this.metropolisPipeline = device.createComputePipeline({
      layout,
      compute: { module, entryPoint: "metropolis" },
    });
    this.params = device.createBuffer({
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.chains = device.createBuffer({
      size: THREADS * CHAIN_BYTES,
      usage: GPUBufferUsage.STORAGE,
    });
    this.stats = device.createBuffer({
      size: COUNTER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    if (timestamps) {
      this.querySet = device.createQuerySet({ type: "timestamp", count: 2 });
      this.resolve = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
    }
    this.resetMetrics();
  }

  get timestamps() {
    return Boolean(this.querySet);
  }

  get stepsPerLane() {
    return this.steps;
  }

  setHistogram(histogram: GPUBuffer) {
    this.histogram = histogram;
    this.group = this.device.createBindGroup({
      layout: this.layout,
      entries: [
        this.params,
        histogram,
        this.chains,
        this.stats,
        this.exclusion.cells,
        this.exclusion.boundary,
      ].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      })),
    });
  }

  private resetMetrics() {
    this.metrics = {
      ...(Object.fromEntries(COUNTERS.map((name) => [name, 0])) as Record<
        (typeof COUNTERS)[number],
        number
      >),
      batches: 0,
      gpuSeconds: 0,
    };
    this.elapsedBefore = 0;
    this.resumedAt = performance.now();
  }

  // Wall-clock seconds spent running, excluding pauses, as the native session counted them.
  elapsed() {
    return this.elapsedBefore + (this.running ? (performance.now() - this.resumedAt) / 1000 : 0);
  }

  // Starts a new histogram and new chains. Dispatches already queued finish first: the clear and
  // the chain restart follow them on the queue, and their results are discarded.
  start(settings: SamplerSettings, running = true) {
    if (!this.histogram) throw new Error("setHistogram must be called before start");
    this.settings = settings;
    ++this.generation;
    this.writeParams(crypto.getRandomValues(new Uint32Array(1))[0]);
    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(this.histogram);
    this.pass(encoder, this.beginPipeline);
    this.device.queue.submit([encoder.finish()]);
    this.running = running;
    this.resetMetrics();
    this.pump();
  }

  pause() {
    if (!this.running) return;
    this.elapsedBefore = this.elapsed();
    this.running = false;
  }

  resume() {
    if (this.running || !this.settings) return;
    this.running = true;
    this.resumedAt = performance.now();
    this.pump();
  }

  private writeParams(key: number) {
    const s = this.settings!;
    const u = new Uint32Array(28);
    const f = new Float32Array(u.buffer);
    u.set([
      s.lowr,
      s.highr,
      s.lowg,
      s.highg,
      s.lowb,
      s.highb,
      Math.min(s.lowr, s.lowg, s.lowb),
      Math.max(s.highr, s.highg, s.highb),
      s.width,
      s.height,
      THREADS,
      this.steps,
      s.seeding,
      key,
      this.exclusion.size,
      this.exclusion.boundaryCount,
    ]);
    // The view is rotated as the TIFF output is: Re grows downward, Im rightward. With mirroring,
    // the left edge moves by at most a quarter pixel so that the real axis falls on a column edge
    // or centre: then the mirror image of each column is exactly one column.
    const mirror = mirrorHelps(s);
    let minim = s.cim - s.width / 2 / s.scale;
    let axis = 0;
    if (mirror) {
      axis = Math.round(-2 * minim * s.scale);
      minim = -axis / 2 / s.scale;
    }
    this.mirrorAxis = Math.max(axis, 0);
    f.set(
      [
        s.cre - s.height / 2 / s.scale,
        minim,
        s.scale,
        ((s.radius / 100) * Math.min(s.width, s.height)) / s.scale,
        s.exponent_l,
        s.exponent_c,
        s.chain_scale,
      ],
      16
    );
    u[23] = s.sampler;
    u[24] = mirror ? 1 : 0;
    f[25] = mirror ? Math.min(-minim, minim + s.width / s.scale) : 0;
    f[26] = escapeNorm(s.cre - s.height / 2 / s.scale, minim, s);
    this.device.queue.writeBuffer(this.params, 0, u);
  }

  private pass(
    encoder: GPUCommandEncoder,
    pipeline: GPUComputePipeline,
    timestampWrites?: GPUComputePassTimestampWrites
  ) {
    const pass = encoder.beginComputePass(timestampWrites ? { timestampWrites } : {});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group!);
    pass.dispatchWorkgroups(THREADS / 64);
    pass.end();
  }

  private pump() {
    try {
      while (this.running && this.inFlight < IN_FLIGHT) this.dispatch();
    } catch (error) {
      this.pause();
      this.onError(error);
    }
  }

  private dispatch() {
    const readback =
      this.readbacks.pop() ??
      this.device.createBuffer({
        size: TIMESTAMP_OFFSET + 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
    this.writeParams(0);
    const encoder = this.device.createCommandEncoder();
    encoder.clearBuffer(this.stats);
    this.pass(
      encoder,
      this.metropolisPipeline,
      this.querySet && {
        querySet: this.querySet,
        beginningOfPassWriteIndex: 0,
        endOfPassWriteIndex: 1,
      }
    );
    encoder.copyBufferToBuffer(this.stats, 0, readback, 0, COUNTER_BYTES);
    if (this.querySet && this.resolve) {
      encoder.resolveQuerySet(this.querySet, 0, 2, this.resolve, 0);
      encoder.copyBufferToBuffer(this.resolve, 0, readback, TIMESTAMP_OFFSET, 16);
    }
    const generation = this.generation;
    const submitted = performance.now();
    this.device.queue.submit([encoder.finish()]);
    ++this.inFlight;
    readback
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        const data = readback.getMappedRange();
        const counters = new Uint32Array(data, 0, COUNTERS.length);
        const [begin, end] = new BigUint64Array(data, TIMESTAMP_OFFSET, 2);
        // Without timestamps, the time since the previous completion approximates the GPU time
        // of this dispatch while another one is queued behind it.
        const now = performance.now();
        const seconds =
          this.querySet && end > begin
            ? Number(end - begin) / 1e9
            : (now - Math.max(submitted, this.lastDone)) / 1000;
        this.lastDone = now;
        if (generation === this.generation) {
          COUNTERS.forEach((name, i) => (this.metrics[name] += counters[i]));
          ++this.metrics.batches;
          this.metrics.gpuSeconds += seconds;
        }
        readback.unmap();
        this.readbacks.push(readback);
        // Long dispatches risk the GPU watchdog and delay the display.
        if (seconds * 1000 < TARGET_MS * 0.7) {
          this.steps = Math.min(MAX_STEPS, Math.round(this.steps * 1.25));
        } else if (seconds * 1000 > TARGET_MS * 1.5) {
          this.steps = Math.max(MIN_STEPS, Math.round(this.steps * 0.7));
        }
        if (generation === this.generation) this.onBatch();
      })
      .catch((error: unknown) => {
        readback.destroy();
        this.pause();
        this.onError(error);
      })
      .finally(() => {
        --this.inFlight;
        this.pump();
      });
  }
}
