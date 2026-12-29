import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AuditionError } from "../errors.js";

const run = promisify(execFile);

export interface Measurement {
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  rmsDbfs: number | null;
  noiseFloorDbfs: number | null;
  dcOffset: number | null;
}

/** Reads the summaries FFmpeg prints at the end of a run. "-inf" and missing values become null. */
export function parseMeasurement(log: string): Measurement {
  const loudness = log.slice(log.lastIndexOf("Integrated loudness:"));
  const stats = log.slice(log.lastIndexOf("] Overall"));
  const read = (text: string, pattern: RegExp) => {
    const value = Number(pattern.exec(text)?.[1] ?? NaN);
    return Number.isFinite(value) ? value : null;
  };
  return {
    integratedLufs: read(loudness, /\bI:\s+(-?[\d.]+) LUFS/),
    loudnessRangeLu: read(loudness, /\bLRA:\s+(-?[\d.]+) LU/),
    truePeakDbtp: read(loudness, /\bPeak:\s+(-?[\d.]+) dBFS/),
    samplePeakDbfs: read(stats, /Peak level dB: (-?[\d.]+)/),
    rmsDbfs: read(stats, /RMS level dB: (-?[\d.]+)/),
    noiseFloorDbfs: read(stats, /Noise floor dB: (-?[\d.]+)/),
    dcOffset: read(stats, /DC offset: (-?[\d.]+)/),
  };
}

/** Measures a file with FFmpeg: loudness by EBU R128, true peak and level statistics. */
export async function measure(ffmpeg: string, path: string): Promise<Measurement> {
  try {
    const { stderr } = await run(
      ffmpeg,
      ["-hide_banner", "-nostats", "-nostdin", "-i", path, "-map", "0:a:0", "-af", "astats=measure_perchannel=none,ebur128=peak=true:framelog=quiet", "-f", "null", "-"],
      { windowsHide: true, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return parseMeasurement(stderr);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AuditionError("FFMPEG_MISSING", "FFmpeg was not found.", "Install FFmpeg or set AUDITION_MCP_FFMPEG to its path.");
    }
    throw new AuditionError("MEASURE_FAILED", `FFmpeg could not measure ${path}: ${(e as { stderr?: string }).stderr?.trim().split("\n").pop() ?? String(e)}`);
  }
}
