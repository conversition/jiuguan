/** One background turn starts at most one operation. Alternate the first
 * choice so a continuously busy preparation queue cannot starve publishing. */
export function createVoicePreparationFairness() {
  let next:'trial'|'prepare'='trial';
  return async function run(operations:{trial:()=>Promise<{started:boolean}>;prepare:()=>Promise<{started:boolean}>}) {
    const first=next,second=first==='trial'?'prepare':'trial';next=second;
    const result=await operations[first]();
    return result.started?result:operations[second]();
  };
}
