import { newId, ReelError } from "./util.js";

export interface JobCtx {
  progress: (message: string, fraction?: number) => void;
  signal: AbortSignal;
}

interface Job {
  id: string;
  kind: string;
  state: "running" | "done" | "failed" | "cancelled";
  message: string;
  fraction?: number;
  started: number;
  finished?: number;
  result?: unknown;
  error?: { code: string; message: string; fix?: string };
  abort: AbortController;
  promise: Promise<void>;
}

const jobs = new Map<string, Job>();

/** How long a tool call waits for its job before returning a job_id instead. */
export const DEFAULT_WAIT_S = Number(process.env.REELFOOT_WAIT_S || 50);

export function startJob(kind: string, fn: (ctx: JobCtx) => Promise<unknown>): Job {
  const abort = new AbortController();
  const job: Job = { id: newId("job"), kind, state: "running", message: "Starting", started: Date.now(), abort, promise: Promise.resolve() };
  const ctx: JobCtx = {
    progress: (message, fraction) => {
      job.message = message;
      if (fraction !== undefined) job.fraction = Math.max(0, Math.min(1, fraction));
    },
    signal: abort.signal,
  };
  job.promise = fn(ctx).then(
    (result) => {
      job.state = "done";
      job.result = result;
      job.message = "Done";
      job.fraction = 1;
      job.finished = Date.now();
    },
    (e: unknown) => {
      job.finished = Date.now();
      if (abort.signal.aborted) {
        job.state = "cancelled";
        job.message = "Cancelled";
        return;
      }
      job.state = "failed";
      const err = e instanceof ReelError ? e : new ReelError("internal_error", e instanceof Error ? e.message : String(e));
      job.error = { code: err.code, message: err.message, fix: err.fix };
      job.message = "Failed";
    },
  );
  jobs.set(job.id, job);
  return job;
}

export function jobView(job: Job): Record<string, unknown> {
  const elapsed = ((job.finished ?? Date.now()) - job.started) / 1000;
  return {
    job_id: job.id,
    kind: job.kind,
    state: job.state,
    message: job.message,
    progress: job.fraction !== undefined ? Math.round(job.fraction * 100) + "%" : undefined,
    elapsed_s: Math.round(elapsed),
    result: job.state === "done" ? job.result : undefined,
    error: job.error,
  };
}

/** Starts a job and waits up to waitS seconds; returns the result if done, else a job handle to poll. */
export async function runJob(kind: string, fn: (ctx: JobCtx) => Promise<unknown>, waitS = DEFAULT_WAIT_S): Promise<{ job: Job; finished: boolean }> {
  const job = startJob(kind, fn);
  let timer: NodeJS.Timeout | undefined;
  const finished = await Promise.race([
    job.promise.then(() => true),
    new Promise<boolean>((r) => (timer = setTimeout(() => r(false), waitS * 1000))),
  ]);
  clearTimeout(timer);
  return { job, finished };
}

export function getJob(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new ReelError("not_found", `No job ${id}.`, "Job ids only last while the server is running.");
  return job;
}

export async function waitJob(id: string, waitS: number): Promise<Job> {
  const job = getJob(id);
  if (job.state === "running" && waitS > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, waitS * 1000)))]);
    clearTimeout(timer);
  }
  return job;
}

/** Cancels a job and waits (up to 10 s) for it to stop, so the reply says "cancelled", not "running". */
export async function cancelJob(id: string): Promise<Job> {
  const job = getJob(id);
  if (job.state === "running") {
    job.message = "Cancelling";
    job.abort.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([job.promise, new Promise((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  }
  return job;
}
