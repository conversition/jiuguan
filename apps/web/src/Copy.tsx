import React,{useEffect,useState} from 'react';

export function Copy({text,label}:{text:string;label:string}) {
  const [note,setNote]=useState('');
  useEffect(()=>{setNote('');},[text]);
  useEffect(()=>{if(note){const id=setTimeout(()=>setNote(''),2200);return ()=>clearTimeout(id);}},[note]);
  return <button onClick={async()=>{
    try {await navigator.clipboard.writeText(text);setNote('已复制');}
    catch {setNote('请手动复制');}
  }}>{note || label}</button>;
}
