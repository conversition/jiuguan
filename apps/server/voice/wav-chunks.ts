/** Locate RIFF payloads without assuming PCM's 44-byte header. Audio encoding
 * validation belongs to joinVoiceWav; these are views into the supplied buffer. */
export function readVoiceWavChunks(wav: Buffer): {format:Buffer;data:Buffer} {
  if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.toString('ascii',0,4) !== 'RIFF'
    || wav.toString('ascii',8,12) !== 'WAVE' || wav.readUInt32LE(4)+8 !== wav.length) throw new Error('voice-output-invalid');
  let format:Buffer|undefined, data:Buffer|undefined, offset=12;
  for (;offset+8<=wav.length;) {
    const name=wav.toString('ascii',offset,offset+4), size=wav.readUInt32LE(offset+4), end=offset+8+size;
    if (end+(size%2)>wav.length) throw new Error('voice-output-invalid');
    if (name === 'fmt ') { if (format || size<16) throw new Error('voice-output-invalid'); format=wav.subarray(offset+8,end); }
    if (name === 'data') { if (data) throw new Error('voice-output-invalid'); data=wav.subarray(offset+8,end); }
    offset=end+(size%2);
  }
  if (offset!==wav.length || !format || !data || !data.length) throw new Error('voice-output-invalid');
  return {format,data};
}
