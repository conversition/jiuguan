/** A browser folder path includes the selected root. Reserve the next component
 * for the character: neither is reliable evidence of a delivery or emotion. */
export function voiceFolderHint(relativePath: string,roleDirectory?:string): {folder: string; emotion: string; delivery: string} | null {
  const parts = relativePath.replaceAll('\\', '/').split('/');
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..')) return null;
  if(roleDirectory) {
    const role=roleDirectory.replaceAll('\\','/').split('/');
    if(role.some(part=>!part||part==='.'||part==='..')||role.length>=parts.length||!role.every((part,index)=>part===parts[index]))return null;
    const labels:Record<string,{emotion?:string;delivery?:string}>={自然:{delivery:'normal'},normal:{delivery:'normal'},neutral:{delivery:'normal'},温柔:{delivery:'gentle'},gentle:{delivery:'gentle'},耳语:{delivery:'whisper'},whisper:{delivery:'whisper'},兴奋:{emotion:'happy'},高兴:{emotion:'happy'},happy:{emotion:'happy'},excited:{emotion:'happy'},悲伤:{emotion:'sad'},难过:{emotion:'sad'},sad:{emotion:'sad'},生气:{emotion:'angry'},愤怒:{emotion:'angry'},angry:{emotion:'angry'}};
    const emotion=new Set<string>(),delivery=new Set<string>(),names:string[]=[];
    for(const part of parts.slice(role.length,-1)){const key=part.normalize('NFKC').trim().toLowerCase(),label=Object.hasOwn(labels,key)?labels[key]:undefined;if(!label)continue;names.push(part);if(label.emotion)emotion.add(label.emotion);if(label.delivery)delivery.add(label.delivery);}
    if(!names.length||emotion.size>1||delivery.size>1)return null;
    return {folder:[...new Set(names)].join(' / '),emotion:[...emotion][0]??'',delivery:[...delivery][0]??''};
  }
  if (parts.length < 4) return null;
  const hints: Record<string, {emotion: string; delivery: string}> = {
    自然:{emotion:'neutral',delivery:''}, 温柔:{emotion:'',delivery:'gentle'}, 耳语:{emotion:'',delivery:'whisper'},
    兴奋:{emotion:'happy',delivery:''}, 悲伤:{emotion:'sad',delivery:''}, 生气:{emotion:'angry',delivery:''},
  };
  // A character named like a tone is ambiguous; do not infer from that path.
  if (Object.hasOwn(hints, parts[1]!)) return null;
  const matches = [...new Set(parts.slice(2, -1).filter(part => Object.hasOwn(hints, part)))];
  if (matches.length !== 1) return null;
  const folder = matches[0]!;
  return {folder, ...hints[folder]!};
}
