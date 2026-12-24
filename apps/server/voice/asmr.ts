import { joinVoiceWav } from './text.ts';
import { readVoiceWavChunks } from './wav-chunks.ts';

/** The caller supplies already-rendered, ordered segments and explicitly selected
 * breathing clips. `after` is a boundary between segments, never a text offset. */
export interface VoiceBreathPlacement { after: number; wav: Buffer; gain: number }
export interface VoiceBreathSegment { text: string; wav: Buffer }

/** Attach user-provided events without changing spoken audio or rewriting text.
 * Clips must already match the renderer's WAV format; no model is trained here. */
export function insertVoiceBreaths(text: string, segments: readonly VoiceBreathSegment[], placements: readonly VoiceBreathPlacement[]): Buffer {
  if (typeof text !== 'string' || !Array.isArray(segments) || !segments.length || segments.length > 4096
    || segments.some(s => !s || typeof s.text !== 'string' || !Buffer.isBuffer(s.wav))
    || segments.map(s=>s.text).join('') !== text || !Array.isArray(placements) || placements.length > 10)
    throw new Error('voice-breath-plan-invalid');
  // Canonicalization also validates RIFF bounds and matching speech formats.
  const spoken = joinVoiceWav(segments.map(s=>s.wav));
  const format = readVoiceWavChunks(spoken).format.subarray(0,16);
  const encoding = format.readUInt16LE(0), channels = format.readUInt16LE(2), rate = format.readUInt32LE(4);
  const align = format.readUInt16LE(12), bits = format.readUInt16LE(14);
  if (![1,2].includes(channels) || rate < 8000 || rate > 192000
    || !((encoding === 1 && bits === 16) || (encoding === 3 && bits === 32))
    || align !== channels * bits / 8 || format.readUInt32LE(8) !== rate * align) throw new Error('voice-breath-format-invalid');
  const chosen = new Map<number,Buffer>(); let totalFrames = 0;
  for (const event of placements) {
    if (!event || !Number.isSafeInteger(event.after) || event.after < 1 || event.after >= segments.length || chosen.has(event.after)
      || !Buffer.isBuffer(event.wav) || !Number.isFinite(event.gain) || event.gain < 0 || event.gain > 0.25)
      throw new Error('voice-breath-plan-invalid');
    let clip:Buffer;
    try { clip=joinVoiceWav([event.wav]); } catch { throw new Error('voice-breath-audio-invalid'); }
    const chunks=readVoiceWavChunks(clip);
    if (!chunks.format.subarray(0,16).equals(format)) throw new Error('voice-breath-format-mismatch');
    const data = chunks.data; const frames = data.length / align;
    totalFrames += frames;
    if (frames > rate * 3 || totalFrames > rate * 12) throw new Error('voice-breath-duration-invalid');
    const fade = Math.max(1, Math.min(Math.floor(rate * 0.02),Math.floor(frames / 2)));
    for (let frame=0; frame<frames; frame++) {
      const envelope = Math.min(1, frame / fade, (frames - frame - 1) / fade);
      for (let channel=0; channel<channels; channel++) {
        const at=frame*align+channel*(bits/8);
        if (encoding===1) {
          const value=data.readInt16LE(at)*event.gain*envelope;
          data.writeInt16LE(Math.round(Math.max(-8192,Math.min(8191,value))),at);
        } else {
          const sample=data.readFloatLE(at);
          if (!Number.isFinite(sample)) throw new Error('voice-breath-audio-invalid');
          data.writeFloatLE(Math.max(-0.25,Math.min(0.25,sample*event.gain*envelope)),at);
        }
      }
    }
    chosen.set(event.after,clip);
  }
  const result: Buffer[]=[];
  for (let i=0;i<segments.length;i++) { result.push(segments[i]!.wav); const event=chosen.get(i+1); if(event) result.push(event); }
  return joinVoiceWav(result);
}
