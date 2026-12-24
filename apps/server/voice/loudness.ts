import { spawn } from 'node:child_process';
import { readVoiceWavChunks } from './wav-chunks.ts';

export interface VoiceLoudnessMeasurement {
  /** null means FFmpeg reported negative infinity, never a fabricated value. */
  integratedLufs: number | null;
  truePeakDbtp: number | null;
}
export interface VoiceLoudnessReport {
  before: VoiceLoudnessMeasurement;
  after: VoiceLoudnessMeasurement;
  mode: 'integrated' | 'peak-only' | 'silence';
  gainDb: number;
  targetLufs: number;
  maximumTruePeakDbtp: number;
  maximumBoostDb: number;
  peakSafetyMarginDb: number;
  targetReached: boolean;
  compression: false;
}
export interface VoiceLoudnessNormalizerOptions {
  preventBoost?:boolean;
  ffmpeg: string;
  /** Test seam: return measurements only; production always measures via FFmpeg. */
  measure?: (wav: Buffer) => Promise<VoiceLoudnessMeasurement>;
}

const TARGET_LUFS = -18, MAX_PEAK_DBTP = -1, PEAK_MARGIN_DB = 0.05, MAX_BOOST_DB = 12;
const MAX_BYTES = 128 * 1024 * 1024, MAX_STDERR = 64 * 1024, TIMEOUT_MS = 30_000;
const fail = (code: string): Error => new Error(`voice-loudness-${code}`);

function inspect(wav: Buffer) {
  if (!Buffer.isBuffer(wav) || wav.length > MAX_BYTES) throw fail('input-invalid');
  let chunks: ReturnType<typeof readVoiceWavChunks>;
  try { chunks = readVoiceWavChunks(wav); } catch { throw fail('format-invalid'); }
  const {format, data} = chunks;
  const encoding = format.readUInt16LE(0), channels = format.readUInt16LE(2), rate = format.readUInt32LE(4);
  const align = format.readUInt16LE(12), bits = format.readUInt16LE(14), bytes = bits / 8;
  if (!((encoding === 1 && bits === 16) || (encoding === 3 && bits === 32))
    || channels < 1 || channels > 8 || rate < 8000 || rate > 192000
    || align !== channels * bytes || format.readUInt32LE(8) !== rate * align || data.length % align
    || !(format.length === 16 || (format.length === 18 && format.readUInt16LE(16) === 0))) throw fail('format-invalid');
  let samplePeak = 0;
  for (let offset = 0; offset < data.length; offset += bytes) {
    const sample = encoding === 1 ? data.readInt16LE(offset) / 32768 : data.readFloatLE(offset);
    if (!Number.isFinite(sample)) throw fail('sample-nonfinite');
    samplePeak = Math.max(samplePeak, Math.abs(sample));
  }
  return {data, encoding, bytes, samplePeak};
}

function validMeasurement(value: VoiceLoudnessMeasurement): VoiceLoudnessMeasurement {
  if (!value || ![value.integratedLufs, value.truePeakDbtp].every(number => number === null || Number.isFinite(number)))
    throw fail('measurement-invalid');
  return {integratedLufs: value.integratedLufs, truePeakDbtp: value.truePeakDbtp};
}

function parseMeasurement(stderr: string): VoiceLoudnessMeasurement {
  const metric = (value: unknown): number | null => {
    if (value === '-inf' || value === '-Infinity') return null;
    if (typeof value !== 'string' || !value.trim() || !Number.isFinite(Number(value))) throw fail('measurement-invalid');
    return Number(value);
  };
  for (const block of (stderr.match(/\{[^{}]+\}/g) ?? []).reverse()) {
    let result: Record<string, unknown>;
    try { result = JSON.parse(block) as Record<string, unknown>; } catch { continue; }
    if ('input_i' in result && 'input_tp' in result)
      return validMeasurement({integratedLufs: metric(result.input_i), truePeakDbtp: metric(result.input_tp)});
  }
  throw fail('measurement-invalid');
}

function measureFfmpeg(ffmpeg: string, wav: Buffer, timeoutMs: number): Promise<VoiceLoudnessMeasurement> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-i', 'pipe:0', '-map', '0:a:0', '-af',
      'loudnorm=I=-18:TP=-1:LRA=11:print_format=json', '-f', 'null', '-'],
    {windowsHide: true, shell: false, stdio: ['pipe', 'ignore', 'pipe']});
    let settled = false, bytes = 0;
    const pieces: Buffer[] = [];
    const finish = (error?: Error, value?: VoiceLoudnessMeasurement) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value!);
    };
    const timer = setTimeout(() => { child.kill(); finish(fail('timeout')); }, timeoutMs);
    child.on('error', (error: NodeJS.ErrnoException) => finish(fail(error.code === 'ENOENT' ? 'ffmpeg-unavailable' : 'process-failed')));
    child.stderr.on('data', (piece: Buffer) => {
      bytes += piece.length;
      if (bytes > MAX_STDERR) { child.kill(); finish(fail('measurement-output-limit')); }
      else pieces.push(piece);
    });
    // The exit/error event determines success; an early exit can close stdin first.
    child.stdin.on('error', () => {});
    child.on('close', code => {
      if (settled) return;
      if (code !== 0) { finish(fail('process-failed')); return; }
      try { finish(undefined, parseMeasurement(Buffer.concat(pieces).toString('utf8'))); }
      catch { finish(fail('measurement-invalid')); }
    });
    child.stdin.end(wav);
  });
}

async function withinDeadline<T>(operation: Promise<T>, remainingMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(fail('timeout')), remainingMs);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Apply one constant gain to a private WAV copy. FFmpeg output is discarded:
 * loudnorm is a meter here, not a compressor or an audio rendering stage. */
export function createVoiceLoudnessNormalizer(options: VoiceLoudnessNormalizerOptions):
  (wav: Buffer) => Promise<{wav: Buffer; report: VoiceLoudnessReport}> {
  if (!options || typeof options.ffmpeg !== 'string' || !options.ffmpeg.trim() || options.ffmpeg.includes('\0'))
    throw fail('ffmpeg-unavailable');
  return async wav => {
    const deadline = Date.now() + TIMEOUT_MS;
    // Inspect before allocating, then snapshot against mutation by the caller.
    inspect(wav);
    const original = Buffer.from(wav), originalInfo = inspect(original);
    const measure = async (audio: Buffer) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw fail('timeout');
      return validMeasurement(await (options.measure
        ? withinDeadline(options.measure(audio), remaining)
        : measureFfmpeg(options.ffmpeg, audio, remaining)));
    };
    const before = await measure(original);
    const mode = originalInfo.samplePeak === 0 ? 'silence' : before.integratedLufs === null ? 'peak-only' : 'integrated';
    if (mode !== 'silence' && before.truePeakDbtp === null) throw fail('peak-unmeasurable');
    const samplePeakDb = originalInfo.samplePeak ? 20 * Math.log10(originalInfo.samplePeak) : -Infinity;
    // Very short signals without gated integrated loudness are attenuated only.
    const gainDb = mode === 'silence' ? 0 : Math.min(mode === 'integrated' ? TARGET_LUFS - before.integratedLufs! : 0,
      MAX_PEAK_DBTP - PEAK_MARGIN_DB - before.truePeakDbtp!, options.preventBoost?0:MAX_BOOST_DB,
      MAX_PEAK_DBTP - PEAK_MARGIN_DB - samplePeakDb);
    const gain = 10 ** (gainDb / 20), result = Buffer.from(original), info = inspect(result);
    for (let offset = 0; offset < info.data.length; offset += info.bytes) {
      if (info.encoding === 1) {
        const sample = Math.round(info.data.readInt16LE(offset) * gain);
        if (sample < -32768 || sample > 32767) throw fail('sample-overflow');
        info.data.writeInt16LE(sample, offset);
      } else {
        const sample = info.data.readFloatLE(offset) * gain;
        if (!Number.isFinite(sample)) throw fail('sample-overflow');
        info.data.writeFloatLE(sample, offset);
      }
    }
    const after = await measure(result);
    if (mode !== 'silence' && after.truePeakDbtp === null) throw fail('peak-unmeasurable');
    if (after.truePeakDbtp !== null && after.truePeakDbtp > MAX_PEAK_DBTP) throw fail('peak-exceeded');
    return {wav: result, report: {before, after, mode, gainDb, targetLufs: TARGET_LUFS,
      maximumTruePeakDbtp: MAX_PEAK_DBTP, maximumBoostDb: MAX_BOOST_DB, peakSafetyMarginDb: PEAK_MARGIN_DB,
      targetReached: after.integratedLufs !== null && Math.abs(after.integratedLufs - TARGET_LUFS) <= 0.3, compression: false}};
  };
}
