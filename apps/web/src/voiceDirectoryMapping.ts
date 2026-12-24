/** Session-only review suggestions. A directory is scoped to one upload job;
 * it is never evidence of identity or absence of overlapping voices. */
export interface VoiceDirectoryMapping {jobId:string;directory:string;voiceId:string;voiceName:string}

export function voiceDirectoryOptions(path:string):string[] {
  const parts=path.replaceAll('\\','/').split('/');
  if(parts.length<2 || parts.some(part=>!part || part==='.' || part==='..' || part.includes(':') || part.includes('\0'))) return [];
  return parts.slice(0,-1).map((_,index)=>parts.slice(0,index+1).join('/'));
}

export function voiceDirectorySuggestion(jobId:string,path:string,mappings:readonly VoiceDirectoryMapping[]):VoiceDirectoryMapping|null {
  const directories=voiceDirectoryOptions(path);
  const matches=mappings.filter(mapping=>mapping.jobId===jobId && directories.includes(mapping.directory));
  return matches.sort((a,b)=>b.directory.length-a.directory.length)[0] ?? null;
}
