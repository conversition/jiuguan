import {z} from 'zod';
import type {StylePolicy} from '../../packages/core/public/prompt-envelope.ts';
import patterns from './art-style-terms.json' with {type:'json'};

export const stylePolicySchema=z.object({
  mode:z.enum(['clean','original','custom']),
  preservedTerms:z.array(z.string()).optional(),
  excludedTerms:z.array(z.string()).optional(),
});

// The native Paipi runner uses the same patterns. Only classify recipe slots.
// Authored text is used for deduplication and is never sent through a filter.
const matcher=(keys:string[])=>new RegExp(keys.join('|'),'iu');
const composition=matcher(patterns.composition),identity=matcher(patterns.identity),artist=matcher(patterns.artist);
const split=(text:string)=>text.split(/[,，\r\n]+/).map(s=>s.trim()).filter(Boolean);
const key=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/\\([()])/g,'$1')
  .replace(/^\((.*?)(?::[+-]?[\d.]+)?\)$/,'$1').replace(/[_\s-]+/g,' ').trim();

function category(tag:string) {
  if(composition.test(tag))return 'composition';
  if(artist.test(tag))return 'style';
  // A single unqualified token can be an artist handle such as ShuFen.
  // Descriptive phrases need an artist/medium cue or explicit preservation.
  return identity.test(tag)||tag.includes(' ')?'identity':'style';
}

export function classifyStyleTerms(recipe:string,loraTerms:readonly string[]=[]) {
  const terms=new Map<string,string>();
  const triggers=new Set<string>();
  for(const term of split(recipe))if(!terms.has(key(term)))terms.set(key(term),term);
  for(const term of loraTerms.flatMap(split)){
    const id=key(term);
    triggers.add(id);
    if(!terms.has(id))terms.set(id,term);
  }
  return Array.from(terms,([id,text])=>({text,kind:triggers.has(id)?'lora' as const:category(id)}));
}

export function applyStylePolicy(recipe:string,policy?:StylePolicy,loraTerms:readonly string[]=[],authored=''){
  const custom=policy?.mode==='custom';
  const keep=new Set(custom?policy.preservedTerms?.flatMap(split).map(key):[]);
  const omit=new Set(custom?policy.excludedTerms?.flatMap(split).map(key):[]);
  const present=new Set(split(authored).map(key));
  return classifyStyleTerms(recipe,loraTerms).filter(({kind,text})=>{
    const id=key(text);
    if(present.has(id))return false;
    if(kind==='lora'||policy?.mode==='original'||keep.has(id))return true;
    return kind==='style'&&!omit.has(id);
  }).map(term=>term.text).join(', ');
}
