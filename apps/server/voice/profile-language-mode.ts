import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';

export type VoiceProfileLanguageMode = 'ja-to-zh' | 'zh-to-zh';
export function sourceLanguage(value:string|null):'ja'|'zh'|'unknown'|'other' {
  const language=value?.trim().toLowerCase().replaceAll('_','-');
  if(!language||['und','unknown','auto'].includes(language))return 'unknown';
  if(language==='japanese'||language==='ja'||language.startsWith('ja-'))return 'ja';
  if(language==='chinese'||language==='zh'||language.startsWith('zh-')||language==='cmn'||language.startsWith('cmn-'))return 'zh';
  return 'other';
}
const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const validMode = (value:unknown):value is VoiceProfileLanguageMode => value === 'ja-to-zh' || value === 'zh-to-zh';

/** This file is stored with voice assets and captured under the voice snapshot gate. */
export class VoiceProfileLanguageModes {
  readonly #file:string;
  constructor(voiceRoot:string) { this.#file=join(voiceRoot,'profile-language-modes.json'); }
  #checkRoot(){
    const dir=dirname(this.#file),info=lstatSync(dir);
    if(!info.isDirectory()||info.isSymbolicLink()||relative(dir,realpathSync.native(dir))!=='')
      throw Error('voice-language-mode-storage-invalid');
  }
  #load():Map<string,VoiceProfileLanguageMode> {
    this.#checkRoot();
    const entries=new Map<string,VoiceProfileLanguageMode>();
    let stat:ReturnType<typeof lstatSync>;
    try{stat=lstatSync(this.#file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return entries;throw new Error('voice-language-mode-storage-invalid');}
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>32*1024*1024)throw new Error('voice-language-mode-storage-invalid');
    let value:unknown;
    try{
      const fd=openSync(this.#file,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
      try{
        const info=fstatSync(fd);
        if(!info.isFile()||info.dev!==stat.dev||info.ino!==stat.ino||info.nlink!==1||info.size!==stat.size)throw Error();
        value=JSON.parse(readFileSync(fd,'utf8'));
      }finally{closeSync(fd);}
    }catch{throw new Error('voice-language-mode-storage-invalid');}
    if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('voice-language-mode-storage-invalid');
    const doc=value as Record<string,unknown>;
    if(Object.keys(doc).sort().join(',')!=='profiles,version'||doc.version!==1||!Array.isArray(doc.profiles)||doc.profiles.length>100000)throw new Error('voice-language-mode-storage-invalid');
    for(const raw of doc.profiles){
      if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('voice-language-mode-storage-invalid');
      const row=raw as Record<string,unknown>;
      if(Object.keys(row).sort().join(',')!=='id,mode'||typeof row.id!=='string'||!validId.test(row.id)||!validMode(row.mode)||entries.has(row.id))throw new Error('voice-language-mode-storage-invalid');
      entries.set(row.id,row.mode);
    }
    return entries;
  }
  get(id:string):VoiceProfileLanguageMode|undefined { if(!validId.test(id))throw new Error('voice-library-invalid');return this.#load().get(id); }
  set(id:string,mode:VoiceProfileLanguageMode):void {
    if(!validId.test(id)||!validMode(mode))throw new Error('voice-library-invalid');
    const entries=this.#load();entries.set(id,mode);
    this.#save(entries);
  }
  delete(id:string,commit:()=>void=()=>{}):void {
    if(!validId.test(id))throw new Error('voice-library-invalid');
    const entries=this.#load();
    const prior=entries.get(id);
    if(!prior)return commit();
    entries.delete(id);
    this.#save(entries);
    try{commit();}
    catch(error){
      entries.set(id,prior);
      this.#save(entries);
      throw error;
    }
  }
  #save(entries:Map<string,VoiceProfileLanguageMode>){
    this.#checkRoot();
    if(entries.size>100000)throw new Error('voice-language-mode-storage-invalid');
    const temp=`${this.#file}.${randomUUID()}.tmp`;
    try{const fd=openSync(temp,'wx');try{writeFileSync(fd,JSON.stringify({version:1,profiles:[...entries].map(([id,mode])=>({id,mode}))}),'utf8');fsyncSync(fd);}finally{closeSync(fd);}renameSync(temp,this.#file);}
    finally{try{rmSync(temp,{force:true});}catch{/* original error is authoritative */}}
  }
}
