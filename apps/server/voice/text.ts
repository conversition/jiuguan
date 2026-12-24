export function extractVoiceText(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 100_000) throw new Error('voice-text-invalid');
  const visible=raw.replace(/<!--[\s\S]*?(?:-->|$)|\x60{3}[\s\S]*?(?:\x60{3}|$)/gu,'');
  // Paired regexes stop at the first nested close and can expose private text.
  const stack:string[]=[];
  let cursor=0,text='';
  for(const tag of visible.matchAll(/<(\/?)(think|thinking|analysis|updatevariables?|update_variables|era_data|script|style)\b[^<>]*>/giu)){
    const name=tag[2]!.toLowerCase();
    if(tag[1]){
      if(stack.pop()!==name)throw new Error('voice-text-unsupported-markup');
      if(!stack.length)cursor=tag.index!+tag[0].length;
    }else{
      if(!stack.length)text+=visible.slice(cursor,tag.index);
      stack.push(name);
    }
  }
  if(stack.length)throw new Error('voice-text-unsupported-markup');
  text+=visible.slice(cursor);
  if(/<(?:think|thinking|analysis|updatevariables?|update_variables|era_data|script|style|gal_inface)\b/iu.test(text))throw new Error('voice-text-unsupported-markup');
  text=text.replace(/<(?:\/?[a-z]|!)[^<>]*(?:>|$)/giu,'');
  text = text.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gu,'$1').replace(/[*_~`#]/gu,'').trim();
  if (!text) throw new Error('voice-text-empty');
  return text;
}
function escapedAt(text: string, at: number): boolean {
  let backslashes = 0;
  while (at > 0 && text[--at] === '\\') backslashes++;
  return backslashes % 2 === 1;
}

/** Preserve sentence groups and quote endings before falling back to clauses.
 * `max` is a hard UTF-16 bound for the worker; the returned chunks reproduce the
 * input exactly. This is a transport splitter, not a semantic/performance agent. */
export function splitVoiceText(text: string, max = 300): string[] {
  if (!Number.isInteger(max) || max < 2) throw new Error('voice-segment-size-invalid');
  if (!text) return [];
  const out: string[] = [], depth = new Uint32Array(text.length + 1);
  const quoteCloses = new Set<number>(), stack: string[] = [];
  const closeFor: Record<string, string> = { '“':'”', '「':'」', '『':'』' };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' && !escapedAt(text, i)) {
      if (stack.at(-1) === '"') { stack.pop(); quoteCloses.add(i); }
      else stack.push(ch);
    } else if (closeFor[ch]) stack.push(closeFor[ch]!);
    else if (stack.at(-1) === ch) { stack.pop(); quoteCloses.add(i); }
    depth[i + 1] = stack.length;
  }
  // Precompute suffix runs so repeated punctuation/whitespace stays linear.
  const closingEnd = new Uint32Array(text.length + 1), whitespaceEnd = new Uint32Array(text.length + 1);
  closingEnd[text.length] = whitespaceEnd[text.length] = text.length;
  for (let i = text.length - 1; i >= 0; i--) {
    closingEnd[i] = /[。！？!?….）)\]】]/u.test(text[i]!) || quoteCloses.has(i) ? closingEnd[i + 1]! : i;
    whitespaceEnd[i] = /\s/u.test(text[i]!) ? whitespaceEnd[i + 1]! : i;
  }
  // Strong external sentence ends, sentence ends in long quotations, clauses,
  // then whitespace. Numeric separators and common English abbreviations stay intact.
  const boundaries: number[][] = [[], [], [], [], []];
  const add = (rank: number, position: number) => boundaries[rank]!.push(position);
  const numericSeparator = (i: number) => /\d/u.test(text[i - 1] ?? '') && /\d/u.test(text[i + 1] ?? '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const period = ch === '.' && !numericSeparator(i) && !/[A-Za-z.]/u.test(text[i + 1] ?? '')
      && !/(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)|\b[A-Z])$/u.test(text.slice(Math.max(0, i - 12), i));
    if (/[。！？!?…]/u.test(ch) || period || (ch === '\n' && text[i + 1] === '\n')) {
      const end = closingEnd[i + 1]!;
      const rank = depth[end] === 0 ? 0 : 1;
      add(rank, end);
      add(rank, whitespaceEnd[end]!);
    } else if ((/[，,；;：:]/u.test(ch) && !numericSeparator(i)) || quoteCloses.has(i)) {
      add(depth[i + 1] === 0 ? 2 : 3, i + 1);
    }
    if (/\s/u.test(ch)) add(4, i + 1);
  }
  for (let rank = 0; rank < boundaries.length; rank++) boundaries[rank] = [...new Set(boundaries[rank])].sort((a, b) => a - b);
  const cursors = boundaries.map(() => 0);
  for (let start = 0; start < text.length;) {
    if (text.length - start <= max) { out.push(text.slice(start)); break; }
    const limit = start + max;
    let end = 0;
    for (let rank = 0; rank < boundaries.length; rank++) {
      const positions = boundaries[rank]!;
      while (cursors[rank]! < positions.length && positions[cursors[rank]!]! <= start) cursors[rank] = cursors[rank]! + 1;
      let last = cursors[rank]!;
      while (last < positions.length && positions[last]! <= limit) last++;
      if (last === cursors[rank]) continue;
      end = positions[last - 1]!;
      // Rebalance only the last two chunks, using boundaries of the same quality.
      const minTail = Math.min(48, Math.floor(max / 4));
      if (text.length - end < minTail) {
        for (let candidate = last - 2; candidate >= cursors[rank]!; candidate--) {
          const at = positions[candidate]!;
          if (text.length - at > max || at - start < minTail) break;
          if (text.length - at >= minTail) { end = at; break; }
        }
      }
      break;
    }
    if (!end) {
      end = limit;
      const before = text.charCodeAt(end - 1), after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
    }
    out.push(text.slice(start, end)); start = end;
  }
  return out;
}

/** Add only missing boundary silence. Compatible mixed PCM16/float32 inputs
 * are joined as float32 without resampling or trimming speech. */
export function joinVoiceWav(buffers: Buffer[], pausesAfterMs?: readonly number[]): Buffer {
  return joinVoiceWavWithTimeline(buffers,pausesAfterMs).wav;
}

/** Timeline positions use sample frames so that inserted pauses are excluded
 * from feedback hit testing. Offsets describe the final joined waveform. */
export function joinVoiceWavWithTimeline(buffers: Buffer[], pausesAfterMs?: readonly number[]): {wav:Buffer;sampleRate:number;segments:Array<{index:number;startFrame:number;endFrame:number}>} {
  if (pausesAfterMs && (pausesAfterMs.length !== buffers.length || pausesAfterMs.some(ms => ![0,180,350,650].includes(ms)))) throw new Error('voice-pause-invalid');
  let format: Buffer | undefined; const audio: Buffer[] = [], encodings:boolean[] = [];
  let channels = 0, rate = 0, align = 0, floating = false;
  for (const wav of buffers) {
    if (wav.length < 44 || wav.toString('ascii',0,4) !== 'RIFF' || wav.toString('ascii',8,12) !== 'WAVE' || wav.readUInt32LE(4)+8 !== wav.length) throw new Error('voice-output-invalid');
    let fmt: Buffer | undefined; let data: Buffer | undefined;
    let offset = 12;
    for (; offset+8<=wav.length;) {
      const name=wav.toString('ascii',offset,offset+4); const size=wav.readUInt32LE(offset+4); const end=offset+8+size;
      if (end+(size%2)>wav.length) throw new Error('voice-output-invalid');
      if (name==='fmt ') { if (fmt) throw new Error('voice-output-invalid'); fmt=wav.subarray(offset+8,end); }
      if (name==='data') { if (data) throw new Error('voice-output-invalid'); data=wav.subarray(offset+8,end); }
      offset=end+(size%2);
    }
    if (offset !== wav.length || !fmt || ![16,18].includes(fmt.length) || (fmt.length === 18 && fmt.readUInt16LE(16) !== 0) || !data || !data.length) throw new Error('voice-output-invalid');
    const encoding=fmt.readUInt16LE(0), bits=fmt.readUInt16LE(14);
    channels=fmt.readUInt16LE(2); rate=fmt.readUInt32LE(4); align=fmt.readUInt16LE(12); floating=encoding === 3;
    if (!((encoding === 1 && bits === 16) || (floating && bits === 32))
      || channels < 1 || channels > 8 || rate < 8000 || rate > 192000 || align !== channels*bits/8
      || fmt.readUInt32LE(8) !== rate*align || data.length % align !== 0) throw new Error('voice-output-invalid');
    if (floating) for (let at=0;at<data.length;at+=4) if (!Number.isFinite(data.readFloatLE(at))) throw new Error('voice-output-invalid');
    const normalized=fmt.subarray(0,16);
    if (format && (format.readUInt16LE(2)!==channels || format.readUInt32LE(4)!==rate)) throw new Error('voice-output-format-mismatch');
    if (!format) format=Buffer.from(normalized);
    audio.push(data); encodings.push(floating);
  }
  if (!format || !audio.length) throw new Error('voice-output-invalid');
  if (encodings.some(Boolean) && encodings.some(value=>!value)) {
    // PCM16 → float32 is exact for all integer samples; retain float samples
    // untouched, including values outside [-1,1], for the later normalizer.
    const convertedBytes=audio.reduce((sum,part,index)=>sum+part.length*(encodings[index]?1:2),0);
    if(convertedBytes>128*1024*1024-58)throw new Error('voice-output-too-large');
    for(let i=0;i<audio.length;i++) if(!encodings[i]) {
      const source=audio[i]!, converted=Buffer.allocUnsafe(source.length*2);
      for(let offset=0;offset<source.length;offset+=2)converted.writeFloatLE(source.readInt16LE(offset)/32768,offset*2);
      audio[i]=converted;
    }
    floating=true;align=channels*4;
    format.writeUInt16LE(3,0);format.writeUInt16LE(align,12);format.writeUInt16LE(32,14);format.writeUInt32LE(rate*align,8);
  } else { floating=encodings[0]!;align=channels*(floating?4:2); }
  const edgeSilence = (data:Buffer, trailing:boolean, maximum:number) => {
    const frames=data.length/align; let quiet=0;
    for (;quiet<Math.min(frames,maximum);quiet++) {
      const at=(trailing ? frames-1-quiet : quiet)*align;
      for (let channel=0;channel<channels;channel++) {
        // Deliberately near digital silence: quiet breathing is not silence.
        const sample=floating ? Math.abs(data.readFloatLE(at+channel*4)) : Math.abs(data.readInt16LE(at+channel*2));
        if (sample > (floating ? 0.00001 : 1)) return quiet;
      }
    }
    return quiet;
  };
  const gaps=audio.map((part,index) => {
    if (index === audio.length-1) return 0;
    const target=Math.round(rate*(pausesAfterMs?.[index] ?? 0)/1000);
    if (!target) return 0;
    return Math.max(0,target-edgeSilence(part,true,target)-edgeSilence(audio[index+1]!,false,target))*align;
  });
  const size=audio.reduce((total,part,index) => total+part.length+gaps[index]!,0);
  // IEEE float includes cbSize and a fact sample-count chunk; PCM stays canonical.
  const headerSize=floating ? 58 : 44;
  if (size>128*1024*1024-headerSize) throw new Error('voice-output-too-large');
  const result=Buffer.alloc(headerSize+size); result.write('RIFF',0); result.writeUInt32LE(result.length-8,4); result.write('WAVEfmt ',8);
  result.writeUInt32LE(floating ? 18 : 16,16); format.copy(result,20);
  if (floating) { result.write('fact',38); result.writeUInt32LE(4,42); result.writeUInt32LE(size/align,46); }
  result.write('data',headerSize-8); result.writeUInt32LE(size,headerSize-4);
  let cursor=headerSize;
  const segments=audio.map((part,index) => {
    const startFrame=(cursor-headerSize)/align;part.copy(result,cursor);cursor+=part.length;
    const endFrame=(cursor-headerSize)/align;cursor+=gaps[index]!;
    return {index,startFrame,endFrame};
  });
  return {wav:result,sampleRate:rate,segments};
}
