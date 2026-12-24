import {DatabaseSync} from 'node:sqlite';
import {lstat,mkdir,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import type {VoiceSnapshotGate} from './snapshot-gate.ts';

export const VOICE_DIRECTORY_MAPPING_APPLICATION_ID=0x4a47564d; // JGVM
export const VOICE_DIRECTORY_MAPPING_SCHEMA_VERSION=1;
// JSON escaping can use six ASCII bytes per UTF-16 code unit (e.g. a lone
// surrogate), plus a 128-byte ID and seven bytes of JSON framing.
const MAX_MAPPING_CURSOR_LENGTH=Math.ceil((2048*6+128+7)*4/3);
const fail=(suffix:string)=>new Error(`voice-mapping-${suffix}`);
const id=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value);
const inside=(root:string,path:string)=>{const r=relative(root,path);return !!r&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r);};
export function normalizeVoiceMappingDirectory(value:unknown):string {
  if(typeof value!=='string'||!value||value.length>2048||/[\u0000-\u001f\u007f]/u.test(value))throw fail('invalid');
  const path=value.replaceAll('\\','/');
  // A single-file selection uses an explicit internal root mapping.
  if(path==='.')return path;
  if(path.split('/').some(part=>!part||part==='.'||part==='..'||part.includes(':')))throw fail('invalid');
  return path;
}
type AssertAdmin=()=>void;
type Host={gate:VoiceSnapshotGate;jobExists(jobId:string):boolean;directoryExists(jobId:string,directory:string):boolean;
  filePath(jobId:string,fileId:string):string|null;voiceExists(voiceId:string):boolean};
export type VoiceDirectoryMapping={jobId:string;directory:string;voiceId:string|null;revision:number;updatedAt:number};
const select='SELECT job_id AS jobId,directory,voice_id AS voiceId,revision,updated_at AS updatedAt FROM voice_directory_mappings';
function authorize(check:AssertAdmin){if(typeof check!=='function')throw fail('forbidden');const result=check() as unknown;if(result&&typeof (result as {then?:unknown}).then==='function')throw fail('forbidden');}
function validateExisting(db:DatabaseSync) {
  const tables=(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{name:string}>).map(row=>row.name);
  const columns=db.prepare('PRAGMA table_info(voice_directory_mappings)').all();
  const expected=[['job_id','TEXT',1,1],['directory','TEXT',1,2],['voice_id','TEXT',0,0],['revision','INTEGER',1,0],['updated_at','INTEGER',1,0]];
  if(tables.join(',')!=='voice_directory_mappings'||columns.length!==expected.length||columns.some((col,i)=>col.name!==expected[i]![0]||col.type!==expected[i]![1]||col.notnull!==expected[i]![2]||col.pk!==expected[i]![3]||col.dflt_value!==null)
    ||db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger') LIMIT 1").get())throw fail('schema-unsupported');
  for(const row of db.prepare('SELECT * FROM voice_directory_mappings').iterate()) {
    let validDirectory=false;try{validDirectory=normalizeVoiceMappingDirectory(row.directory)===row.directory;}catch{}
    if(!id(row.job_id)||!validDirectory||!(row.voice_id===null||id(row.voice_id))||typeof row.revision!=='number'||!Number.isSafeInteger(row.revision)||row.revision<1||typeof row.updated_at!=='number'||!Number.isSafeInteger(row.updated_at)||row.updated_at<0)throw fail('schema-unsupported');
  }
}

/** Durable, explicit directory preferences. Neither a mapping nor its removal
 * publishes audio or verifies identity. The host owns the process lock and
 * supplies request-scoped administrator authorization and trusted lookups. */
export class VoiceDirectoryMappings {
  private constructor(private readonly db:DatabaseSync,private readonly host:Host){}
  static async open(dataRoot:string,host:Host) {
    if(!isAbsolute(dataRoot)||!host?.gate||![host.jobExists,host.directoryExists,host.filePath,host.voiceExists].every(x=>typeof x==='function'))throw fail('config-invalid');
    return host.gate.runMutation(async lease=>{
      const root=await realpath(dataRoot),voice=join(root,'voice'),v=await lstat(voice),voiceReal=await realpath(voice);
      if(!v.isDirectory()||v.isSymbolicLink()||!inside(root,voiceReal))throw fail('storage-invalid');
      const staging=join(voiceReal,'upload-staging');await mkdir(staging,{recursive:true});const s=await lstat(staging),stageReal=await realpath(staging);
      if(!s.isDirectory()||s.isSymbolicLink()||!inside(voiceReal,stageReal))throw fail('storage-invalid');
      const file=join(stageReal,'role-mappings.sqlite');let existed=false;
      try{const info=await lstat(file);existed=true;if(!info.isFile()||info.isSymbolicLink())throw fail('storage-invalid');}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      lease.assert();const db=new DatabaseSync(file);
      try {
        const app=Number(db.prepare('PRAGMA application_id').get()?.application_id),version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
        if(!((!existed&&app===0&&version===0)||(app===VOICE_DIRECTORY_MAPPING_APPLICATION_ID&&version===VOICE_DIRECTORY_MAPPING_SCHEMA_VERSION)))throw fail('schema-unsupported');
        if(existed)validateExisting(db);
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS voice_directory_mappings(job_id TEXT NOT NULL,directory TEXT NOT NULL,voice_id TEXT,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(job_id,directory));
          PRAGMA application_id=${VOICE_DIRECTORY_MAPPING_APPLICATION_ID}; PRAGMA user_version=${VOICE_DIRECTORY_MAPPING_SCHEMA_VERSION}; COMMIT;`);
        lease.assert();return new VoiceDirectoryMappings(db,host);
      }catch(error){try{db.exec('ROLLBACK');}catch{}db.close();throw error;}
    });
  }
  private checkJob(jobId:string){if(!id(jobId))throw fail('invalid');if(this.host.jobExists(jobId)!==true)throw fail('job-not-found');}
  getExact(jobId:string,directory:string,assertAdmin:AssertAdmin):VoiceDirectoryMapping|null {
    authorize(assertAdmin);this.checkJob(jobId);const path=normalizeVoiceMappingDirectory(directory);
    if(this.host.directoryExists(jobId,path)!==true)throw fail('directory-not-found');
    return (this.db.prepare(`${select} WHERE job_id=? AND directory=?`).get(jobId,path) as VoiceDirectoryMapping|undefined)??null;
  }
  list(jobId:string,options:{limit?:number;cursor?:string},assertAdmin:AssertAdmin) {
    authorize(assertAdmin);this.checkJob(jobId);const limit=options?.limit??50;
    if(!Number.isSafeInteger(limit)||limit<1||limit>200)throw fail('page-invalid');let after='';
    if(options?.cursor!==undefined){try{if(typeof options.cursor!=='string'||options.cursor.length>MAX_MAPPING_CURSOR_LENGTH||!/^[A-Za-z0-9_-]+$/u.test(options.cursor))throw Error();const parsed=JSON.parse(Buffer.from(options.cursor,'base64url').toString('utf8'));
      if(!Array.isArray(parsed)||parsed.length!==2||parsed[0]!==jobId||normalizeVoiceMappingDirectory(parsed[1])!==parsed[1])throw Error();after=parsed[1];}catch{throw fail('page-invalid');}}
    const rows=this.db.prepare(`${select} WHERE job_id=? AND directory>? ORDER BY directory LIMIT ?`).all(jobId,after,limit+1) as unknown as VoiceDirectoryMapping[];
    const items=rows.slice(0,limit),last=items.at(-1);return {items,nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify([jobId,last.directory])).toString('base64url'):null};
  }
  resolve(jobId:string,fileId:string,assertAdmin:AssertAdmin):VoiceDirectoryMapping|null {
    authorize(assertAdmin);this.checkJob(jobId);if(!id(fileId))throw fail('invalid');
    const file=this.host.filePath(jobId,fileId);if(typeof file!=='string')throw fail('file-not-found');
    const path=normalizeVoiceMappingDirectory(file),parts=path.split('/');parts.pop();
    const lookup=this.db.prepare(`${select} WHERE job_id=? AND directory=?`);
    while(parts.length){const row=lookup.get(jobId,parts.join('/')) as VoiceDirectoryMapping|undefined;
      if(row?.voiceId&&this.host.voiceExists(row.voiceId)===true)return row;parts.pop();}
    const root=lookup.get(jobId,'.') as VoiceDirectoryMapping|undefined;
    if(root?.voiceId&&this.host.voiceExists(root.voiceId)===true)return root;
    return null;
  }
  set(input:{jobId:string;directory:string;voiceId:string;expectedRevision:number},assertAdmin:AssertAdmin) {
    if(!input||!id(input.voiceId))throw fail('invalid');return this.write(input,input.voiceId,assertAdmin);
  }
  revoke(input:{jobId:string;directory:string;expectedRevision:number},assertAdmin:AssertAdmin) {
    if(!input)throw fail('invalid');return this.write(input,null,assertAdmin);
  }
  private write(input:{jobId:string;directory:string;expectedRevision:number},voiceId:string|null,assertAdmin:AssertAdmin) {
    authorize(assertAdmin);this.checkJob(input.jobId);const directory=normalizeVoiceMappingDirectory(input.directory),expected=input.expectedRevision;
    if(!Number.isSafeInteger(expected)||expected<0||expected>=Number.MAX_SAFE_INTEGER)throw fail('invalid');
    const lease=this.host.gate.beginMutation();try{
      this.db.exec('BEGIN IMMEDIATE');try {
        authorize(assertAdmin);lease.assert();this.checkJob(input.jobId);
        if(this.host.directoryExists(input.jobId,directory)!==true)throw fail('directory-not-found');
        if(voiceId!==null&&this.host.voiceExists(voiceId)!==true)throw fail('voice-not-found');
        const current=this.db.prepare(`${select} WHERE job_id=? AND directory=?`).get(input.jobId,directory) as VoiceDirectoryMapping|undefined;
        if((current?.revision??0)!==expected)throw fail('conflict');
        if(!current&&voiceId===null)throw fail('not-found');
        if(current&&current.voiceId===voiceId){this.db.exec('COMMIT');return current;}
        const updatedAt=Date.now(),revision=expected+1;
        this.db.prepare('INSERT INTO voice_directory_mappings VALUES(?,?,?,?,?) ON CONFLICT(job_id,directory) DO UPDATE SET voice_id=excluded.voice_id,revision=excluded.revision,updated_at=excluded.updated_at').run(input.jobId,directory,voiceId,revision,updatedAt);
        lease.assert();this.db.exec('COMMIT');return {jobId:input.jobId,directory,voiceId,revision,updatedAt};
      }catch(error){this.db.exec('ROLLBACK');throw error;}
    }finally{lease.release();}
  }
  close(){this.db.close();}
}
