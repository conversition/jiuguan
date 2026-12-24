import {lstatSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve} from 'node:path';

/** Production's known private data directory keeps non-voice data in place;
 * all other explicit data roots remain isolated unless explicitly overridden. */
export function resolveVoiceDataRoot(dataDir:string,projectRoot:string,env:NodeJS.ProcessEnv=process.env):string {
  const override=env.JG_VOICE_DATA_DIR?.trim();if(override)return resolve(override);
  const local=env.LOCALAPPDATA?.trim();
  if(local){const production=resolve(local,'Jiuguan','public-data');
    const same=process.platform==='win32'?resolve(dataDir).toLowerCase()===production.toLowerCase():resolve(dataDir)===production;
    if(same)return resolve(projectRoot,'runtime','voice','library-data');}
  return resolve(dataDir);
}

/** Reject reparse points and nested roots before creating/acquiring either
 * lock. Resolve every existing ancestor, including when the leaf is new. */
function canonicalPlainRoot(input:string):string {
  const full=resolve(input),missing:string[]=[];let cursor=full,existing='';
  for(;;){try{const st=lstatSync(cursor);if(!st.isDirectory()||st.isSymbolicLink())throw new Error('voice-data-root-invalid');if(!existing)existing=cursor;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;if(existing)throw new Error('voice-data-root-invalid');missing.unshift(cursor.slice(dirname(cursor).length).replace(/^[\\/]+/u,''));}
    const parent=dirname(cursor);if(parent===cursor)break;cursor=parent;
  }
  if(!existing)throw new Error('voice-data-root-invalid');return resolve(realpathSync(existing),...missing);
}
const key=(path:string)=>process.platform==='win32'?path.toLowerCase():path;
function nested(a:string,b:string){const r=relative(key(a),key(b));return !!r&&r!=='..'&&!r.startsWith(`..${process.platform==='win32'?'\\':'/'}`)&&!isAbsolute(r);}
export function validateVoiceDataRoots(dataDir:string,voiceDir:string){
  const data=canonicalPlainRoot(dataDir),voice=canonicalPlainRoot(voiceDir),same=key(data)===key(voice);
  if(!same&&(nested(data,voice)||nested(voice,data)))throw new Error('voice-data-roots-overlap');
  return {data,voice,same};
}
