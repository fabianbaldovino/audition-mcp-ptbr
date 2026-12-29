import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { AuditionError } from "../errors.js";

const run = promisify(execFile);

export interface AuditionProcess {
  pid: number;
  path: string;
}

/** Parses "pid|path" lines and returns the first complete one. */
export function parseProcess(output: string): AuditionProcess | null {
  const match = /^(\d+)\|(.+\.exe)\s*$/im.exec(output);
  return match ? { pid: Number(match[1]), path: match[2]! } : null;
}

/** What the locator asks of the system. Separate so it can be tested without Windows. */
export interface ProcessSystem {
  /** Whether a process with this id exists. Costs microseconds. */
  alive(pid: number): boolean;
  /** Whether the process with this id is Audition: a system query of about 100 ms. */
  isAudition(pid: number): Promise<boolean>;
  /** The open Audition, oldest first, or null. A system query of several hundred ms. */
  search(): Promise<AuditionProcess | null>;
  now(): number;
}

export const windows: ProcessSystem = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // EPERM: the process exists but belongs to someone the server may not signal.
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  async isAudition(pid) {
    const { stdout } = await run("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: 10_000 });
    return stdout.includes('"Adobe Audition');
  },
  async search() {
    // Oldest first: a second, short-lived process may be handing over a script.
    const script =
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Process -Name 'Adobe Audition*' -ErrorAction SilentlyContinue | " +
      'Where-Object MainWindowTitle | Sort-Object StartTime | ForEach-Object { "$($_.Id)|$($_.Path)" }';
    const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 20_000 });
    return parseProcess(stdout);
  },
  now: () => Date.now(),
};

/**
 * Finds the Audition the user has open. It must exist first, because handing over a script would otherwise start one.
 *
 * A known process id is trusted while the process lives and the last call through it succeeded less than a minute
 * ago. Otherwise it is checked through the system, because Windows reuses process ids: a stale id could belong
 * to another program, and the hand-over would then start a new Audition.
 */
export class AuditionLocator {
  private known: AuditionProcess | null = null;
  private lastSuccess: number | null = null;

  constructor(
    private readonly system: ProcessSystem,
    private readonly trustMs = 60_000,
  ) {}

  async find(): Promise<AuditionProcess> {
    if (process.platform !== "win32" && this.system === windows) throw new AuditionError("UNSUPPORTED_PLATFORM", "This server controls Adobe Audition on Windows.");
    const known = this.known;
    if (known && this.system.alive(known.pid)) {
      if (this.lastSuccess !== null && this.system.now() - this.lastSuccess < this.trustMs) return known;
      if (await this.system.isAudition(known.pid)) return known;
    }
    this.known = await this.system.search();
    if (!this.known) throw new AuditionError("AUDITION_NOT_RUNNING", "Adobe Audition is not open.", "Open Audition and try again.");
    return this.known;
  }

  /** A call went through: the process may be trusted for a while. */
  succeeded(): void {
    this.lastSuccess = this.system.now();
  }

  /** A call failed or expired: check the process through the system next time. */
  doubt(): void {
    this.lastSuccess = null;
  }
}

/** Hands a script to the open Audition: a second process passes the file on and exits. */
export function processFile(exe: string, scriptPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ["/C", "es.processFile", `"${scriptPath}"`], { windowsVerbatimArguments: true, stdio: "ignore" });
    child.once("spawn", resolve);
    child.once("error", reject);
  });
}
