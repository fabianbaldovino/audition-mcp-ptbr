import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AuditionError } from "../errors.js";
import { AuditionLocator, processFile, windows } from "./process.js";

export interface TransportOptions {
  /** Private folder for request and response files. */
  workDir: string;
  /** engine.jsx, which Audition evaluates for each request. */
  enginePath: string;
  /** How long one request may wait for Audition, in ms. */
  timeoutMs: number;
  /** How often to resend a request that Audition asked to retry. */
  maxRetries: number;
  locator?: AuditionLocator;
  /** Hands the script to Audition. Replaceable for tests. */
  handOver?: (exe: string, script: string) => Promise<void>;
}

export interface Response {
  id: string;
  ok: boolean;
  data?: unknown;
  retry?: boolean;
  /** Whether a document was still working when the script ended. */
  busy?: boolean;
  error?: { code: string; message: string; hint?: string; line?: number };
  ms?: number;
}

/** What one operation returned, and whether Audition was still working on a document when it answered. */
export interface Reply {
  data: unknown;
  busy: boolean;
}

const toJsx = (path: string) => path.replace(/\\/g, "/");

/** Sends one operation at a time to Audition through script files and waits for its answer. */
export class Transport {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly locator: AuditionLocator;
  private readonly handOver: (exe: string, script: string) => Promise<void>;

  constructor(private readonly options: TransportOptions) {
    this.locator = options.locator ?? new AuditionLocator(windows);
    this.handOver = options.handOver ?? processFile;
  }

  call(op: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const next = this.queue.then(() => this.callNow(op, args));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async callNow(op: string, args: Record<string, unknown>): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.roundTrip(op, args);
      if (res.ok) return { data: res.data, busy: res.busy === true };
      if (res.retry && attempt < this.options.maxRetries) {
        await sleep(Math.min(100 * (attempt + 1), 1_000));
        continue;
      }
      const err = res.error ?? { code: "UNKNOWN", message: "Audition returned no error details." };
      throw new AuditionError(err.code, err.message, err.hint);
    }
  }

  private async roundTrip(op: string, args: Record<string, unknown>): Promise<Response> {
    const { path: exe } = await this.locator.find();
    const id = randomUUID();
    const dir = this.options.workDir;
    await mkdir(dir, { recursive: true });
    const request = join(dir, `${id}.req.json`);
    const response = join(dir, `${id}.res.json`);
    const failure = `${response}.fail`;
    const script = join(dir, `${id}.jsx`);
    const expires = Date.now() + this.options.timeoutMs;

    await writeFile(request, JSON.stringify({ id, op, args, expires }), "utf8");
    await writeFile(
      script,
      "\uFEFF" +
        `$.global.__AUMCP = { request: ${JSON.stringify(toJsx(request))}, response: ${JSON.stringify(toJsx(response))} };\n` +
        `$.evalFile(new File(${JSON.stringify(toJsx(this.options.enginePath))}));\n`,
      "utf8",
    );

    try {
      await this.handOver(exe, script);
      const res = await this.waitFor(response, failure, expires + 2_000);
      if (res.id !== id) throw new AuditionError("PROTOCOL", `Response ${res.id} does not match request ${id}.`);
      if (res.error?.code === "EXPIRED") this.locator.doubt();
      else this.locator.succeeded();
      return res;
    } catch (e) {
      this.locator.doubt();
      throw e;
    } finally {
      await Promise.all([request, response, script, `${response}.part`, failure].map((p) => rm(p, { force: true })));
    }
  }

  private async waitFor(path: string, failure: string, deadline: number): Promise<Response> {
    let delay = 20;
    while (Date.now() < deadline) {
      try {
        return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")) as Response;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      try {
        const reason = (await readFile(failure, "utf8")).replace(/^\uFEFF/, "").trim();
        throw new AuditionError("RESPONSE_FAILED", `Audition ran the request but could not write its answer: ${reason}`, `Check that ${this.options.workDir} is writable. The operation itself may have taken effect.`);
      } catch (e) {
        if (e instanceof AuditionError) throw e;
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 250);
    }
    throw new AuditionError(
      "TIMEOUT",
      "Audition did not answer in time.",
      "Audition runs one script at a time: a dialog left open, or a long operation, holds the queue. A request that has not started is cancelled; one that has may still finish.",
    );
  }
}
