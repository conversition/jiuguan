import { cleanNarrative, promptLimits } from './art-prompt-validation.ts';
import { applyStylePolicy } from './art-style-policy.ts';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { assertArtCanvas, type ArtCanvasDimensions, type ArtStage, type StylePolicy } from '../../packages/core/public/art.ts';

export type ArtStyle = import('../../packages/core/public/art.ts').ArtStyle & { canvas?: ArtCanvasDimensions; id: string; name: string; workflow: string; fingerprint: string; rating?:'sfw'|'nsfw' };
export type ArtLibrary = { enabled: boolean; styles: ArtStyle[]; reason?: string };
export type ComfyImage = { canvas?: ArtCanvasDimensions; data: Buffer; mime: 'image/png' | 'image/jpeg' | 'image/webp'; seed: number };
export type ComfyRequest = {
  stylePolicy?: StylePolicy;
  canvas?: ArtCanvasDimensions;
  monitorClient?:string;
  styleId: string;
  positive: string;
  negative?: string;
  seed?: number;
  signal?: AbortSignal;
  expectedFingerprint?: string;
  onStage?:(stage:ArtStage)=>void;
};

export class ComfyBridgeError extends Error {}
const invalid = '请检查画风卡、API 工作流和节点映射。';
const disabled = '画风库未启用，请先在本地配置中开启。';
const unsafe = '画风库只允许使用本机普通文件和目录。';
const loraError = '请核对 LoRA 目录、模型文件名和同名触发词文件。';
const badImage = 'ComfyUI 未返回可展示的单张图片。';
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const nodePattern = /^\d{1,12}$/;
const MiB = 1024 * 1024;
type Fields = Record<string, unknown>;
type Config = { port: number; loraDir?: string; digest: string };

function check(ok: unknown, message = invalid): asserts ok {
  if (!ok) throw new ComfyBridgeError(message);
}
function object(value: unknown, message = invalid): Fields {
  check(value && typeof value === 'object' && !Array.isArray(value), message);
  return value as Fields;
}
function reason(error: unknown, fallback: string) {
  return error instanceof ComfyBridgeError ? error.message : fallback;
}
function safePart(part: string) {
  return /^[^<>:"/\\|?*\x00-\x1f]{1,255}$/u.test(part) && !/[. ]$/.test(part)
    && !/^(?:CON|AUX|PRN|NUL|COM\d|LPT\d)(?:\.|$)/i.test(part);
}
function directory(path: string) {
  const absolute = resolve(path);
  check(!/^[\\/]{2}/.test(absolute) && lstatSync(absolute).isDirectory()
    && !relative(absolute, realpathSync.native(absolute)), unsafe);
  return absolute;
}
function localFile(root: string, name: string, limit: number, optional = false) {
  check(safePart(name), unsafe);
  const path = join(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return '';
  check(stat?.isFile() && stat.nlink === 1 && stat.size <= limit && !relative(path, realpathSync.native(path)), unsafe);
  return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
}
export function comfyPort(root:string){return config(root).port;}
function config(root: string): Config {
  const text = localFile(directory(root), 'config.json', 16384, true);
  check(text, disabled);
  const value = object(JSON.parse(text));
  check(value.enabled === true, disabled);
  const { port = 8188, loraDir } = value;
  check(typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535,
    '请核对本机 ComfyUI 端口。');
  check(loraDir === undefined || (typeof loraDir === 'string' && isAbsolute(loraDir)
    && !/^[\\/]{2}/.test(loraDir)), loraError);
  return { port, loraDir, digest: createHash('sha256').update(text).digest('hex') };
}
function promptText(value: unknown) {
  check(typeof value === 'string' && value.length <= promptLimits.krea && !value.includes('\0'), '请检查画面描述和画风附加词。');
  return value.trim();
}

// Only inspect the model's file entry. Never open model weights or follow links.
function triggers(dir: string | undefined, name: unknown) {
  check(dir && typeof name === 'string' && /\.safetensors$/i.test(name), loraError);
  const parts = name.split(/[\\/]/);
  check(parts.length <= 16 && parts.every(safePart), loraError);
  const base = parts.pop()!;
  try {
    const folder = parts.reduce((parent, part) => directory(join(parent, part)), directory(dir));
    check(lstatSync(join(folder, base)).isFile(), loraError);
    return [base + '.txt', base.replace(/\.safetensors$/i, '.txt')].map(file => localFile(folder, file, 16384, true));
  } catch { throw new ComfyBridgeError(loraError); }
}

export function h3LoraPrompt(root:string,positive:string,models:unknown[]){
  const {loraDir}=config(root);
  const extra=applyStylePolicy('',undefined,models.flatMap(name=>triggers(loraDir,name)),positive);
  return [positive,extra].filter(Boolean).join(', ');
}

// One local text-to-image stage. Unrecognised custom loaders cannot silently
// activate a LoRA without the matching trigger words.
const supported = new Set([
  'CheckpointLoaderSimple', 'UNETLoader', 'VAELoader', 'CLIPLoader', 'DualCLIPLoader', 'CLIPSetLastLayer',
  'CLIPTextEncode', 'EmptyLatentImage', 'EmptySD3LatentImage', 'KSampler', 'KSamplerAdvanced',
  'LoraLoader', 'LoraLoaderModelOnly', 'VAEDecode', 'VAEDecodeTiled', 'PreviewImage', 'SaveImage',
  'ModelSamplingDiscrete', 'ModelSamplingSD3', 'ModelSamplingAuraFlow', 'ModelSamplingFlux',
]);
// Follow only the validated sampler. Unused latent and model branches are not targets.
function samplerCanvas(graph: Fields, sampling: Fields, override?: ArtCanvasDimensions) {
  function linked(link: unknown) {
    check(Array.isArray(link) && link.length === 2 && typeof link[0] === 'string'
      && Object.hasOwn(graph,link[0]) && link[1] === 0);
    return object(graph[link[0]]);
  }
  if (sampling.latent_image === undefined && override === undefined) return;
  const latent = linked(sampling.latent_image);
  check(latent.class_type === 'EmptyLatentImage' || latent.class_type === 'EmptySD3LatentImage');
  const params = object(latent.inputs);
  const size: unknown = override === undefined ? {width:params.width,height:params.height} : override;
  assertArtCanvas(size);
  const canvas = {width:size.width,height:size.height};
  // Even a recipe-sized submission must align every reachable Flux shift
  // with its latent. Fail closed on cycles, invalid slots and non-model links.
  const shifts:Fields[]=[];
  let next = sampling.model;
  const visited = new Set<Fields>();
  while (next !== undefined) {
    const model = linked(next);
    check(!visited.has(model));
    visited.add(model);
    const inputs = object(model.inputs);
    const type=model.class_type;
    if(type==='CheckpointLoaderSimple'||type==='UNETLoader')break;
    check(type==='LoraLoader'||type==='LoraLoaderModelOnly'||type==='ModelSamplingFlux'||
      type==='ModelSamplingSD3'||type==='ModelSamplingDiscrete'||type==='ModelSamplingAuraFlow');
    if (type==='ModelSamplingFlux') shifts.push(inputs);
    next = inputs.model;
  }
  Object.assign(params,canvas);
  for(const shift of shifts)Object.assign(shift,canvas);
  return canvas;
}

function loadStyle(root: string, id: string, settings: Config) {
  check(typeof id === 'string' && idPattern.test(id));
  const text = localFile(directory(join(root, 'styles')), id + '.json', 65536);
  const card = object(JSON.parse(text));
  const { name, workflow } = card;
  check(typeof name === 'string' && name.trim() && name.length <= 100 && typeof workflow === 'string' && idPattern.test(workflow));
  const raw = localFile(directory(join(root, 'workflows')), workflow + '.json', MiB);
  const graph = object(JSON.parse(raw));
  const bindings = object(card.bindings);
  const positive = object(bindings.positive);
  const negative = bindings.negative === undefined ? undefined : object(bindings.negative);
  const seed = object(bindings.seed);
  const output = bindings.output;
  const terms: string[] = [];
  const nodes = Object.entries(graph);
  check(nodes.length > 0 && nodes.length <= 128);
  for (const [key, value] of nodes) {
    const { class_type: type, inputs } = object(value);
    check(nodePattern.test(key) && typeof type === 'string' && supported.has(type),
      '工作流包含暂不支持的节点，请使用单阶段文生图 API 工作流。');
    const params = object(inputs);
    if (type === 'SaveImage' || type === 'PreviewImage') check(key === output);
    if (type === 'KSampler' || type === 'KSamplerAdvanced') check(key === seed.node);
    if (type === 'EmptyLatentImage' || type === 'EmptySD3LatentImage') check(params.batch_size === 1);
  }
  check(typeof output === 'string' && nodePattern.test(output));
  const outputType = object(graph[output]).class_type;
  check(outputType === 'SaveImage' || outputType === 'PreviewImage');
  check(typeof seed.node === 'string' && nodePattern.test(seed.node));
  const sampler = object(graph[seed.node]);
  check((sampler.class_type === 'KSampler' && seed.input === 'seed')
    || (sampler.class_type === 'KSamplerAdvanced' && seed.input === 'noise_seed'));
  const sampling = object(sampler.inputs);
  check(typeof sampling[seed.input] === 'number');
  function boundText(binding: Fields, link: unknown) {
    check(typeof binding.node === 'string' && nodePattern.test(binding.node) && binding.input === 'text'
      && Array.isArray(link) && link[0] === binding.node && link[1] === 0);
    const encoder = object(graph[binding.node]);
    const inputs = object(encoder.inputs);
    check(encoder.class_type === 'CLIPTextEncode' && typeof inputs.text === 'string');
    return inputs;
  }
  const pos = boundText(positive, sampling.positive);
  const neg = negative && boundText(negative, sampling.negative);
  check(pos !== neg && (neg || !card.negative));
  // A disabled loader or an unused branch in the template must not add tags.
  const active=new Set<Fields>();
  function follow(link:unknown,input:'clip'|'model'){
    const seen=new Set<string>();
    while(Array.isArray(link)&&Object.hasOwn(graph,link[0])&&!seen.has(link[0])){
      seen.add(link[0]);
      const {class_type,inputs}=object(graph[link[0]]);
      const params=object(inputs);
      if((class_type==='LoraLoader'||input==='model'&&class_type==='LoraLoaderModelOnly')&&params['strength_'+input]!==0)
        active.add(params);
      link=params[input];
    }
  }
  follow(sampling.model,'model');
  follow(pos.clip,'clip');
  for(const params of active)terms.push(...triggers(settings.loraDir,params.lora_name));
  const fingerprint = createHash('sha256').update(JSON.stringify([settings.digest, text, raw, terms])).digest('hex');
  const style:ArtStyle={id,name:name.trim(),workflow,fingerprint};
  const canvas = samplerCanvas(graph,sampling);
  if (canvas) style.canvas = canvas;
  if (card.rating==='sfw' || card.rating==='nsfw') style.rating=card.rating;
  return {
    style, graph, pos, neg, sampling, seedKey: seed.input,
    extra: [card.style_trigger,card.prefix,card.positive].map(s=>promptText(s??'')).filter(Boolean).join(', '),
    avoid: promptText(card.negative ?? ''), terms, output,
  };
}

/** Local discovery only. No network request, model data, prompt text or file path in the public inventory. */
export function getArtLibrary(root: string): ArtLibrary {
  try {
    const settings = config(root);
    const styles: ArtStyle[] = [];
    let warning: string | undefined;
    const entries = readdirSync(directory(join(root, 'styles'))).filter(file => file.endsWith('.json')).sort();
    for (const entry of entries) {
      try { styles.push(loadStyle(root, entry.slice(0, -5), settings).style); }
      catch (error) { warning ??= reason(error, invalid); }
    }
    if (!entries.length) warning = '请先加入本地画风卡和 API 工作流。';
    return { enabled: true, styles, ...(warning && { reason: warning }) };
  } catch (error) {
    return { enabled: false, styles: [], reason: reason(error, '请检查画风库目录和本地配置。') };
  }
}

async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  check(reader, 'ComfyUI 返回为空。');
  try {
    check(response.ok, 'ComfyUI 拒绝请求，请检查工作流和模型。');
    check(Number(response.headers.get('content-length')) <= limit, 'ComfyUI 响应过大。');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      check(bytes <= limit, 'ComfyUI 响应过大。');
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function imageMime(data: Buffer, contentType: string | null): ComfyImage['mime'] {
  const mime = contentType?.split(';')[0].toLowerCase().trim();
  if (mime === 'image/png' && data.length > 44 && data.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452'
      && data.toString('latin1', data.length - 8, data.length - 4) === 'IEND') return mime;
  if (mime === 'image/jpeg' && data.length > 10 && data.toString('hex', 0, 3) === 'ffd8ff'
      && data.readUInt16BE(data.length - 2) === 0xffd9) return mime;
  if (mime === 'image/webp' && data.length > 24 && data.toString('latin1', 0, 4) === 'RIFF'
      && data.readUInt32LE(4) + 8 === data.length && /^WEBPVP8[ LX]$/.test(data.toString('latin1', 8, 16))) return mime;
  throw new ComfyBridgeError(badImage);
}

// The session endpoint and the worker can observe the same abort.
const cancellations=new Map<string,Promise<number>>();
export async function cancelComfyPrompts(port:number,promptIds:readonly string[],clientId?:string){
  const ids=[...new Set(promptIds.filter(Boolean))];
  if(!ids.length&&!clientId)return 0;
  const key=JSON.stringify([port,ids.length?ids.sort():clientId]);
  const pending=cancellations.get(key);
  if(pending)return pending;
  const base='http://127.0.0.1:'+port;
  const options={signal:AbortSignal.timeout(3000),redirect:'error' as const};
  const post=(path:string,body:unknown)=>fetch(base+path,{...options,method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(body)}).catch(()=>undefined);
  async function stop(){
    if(ids.length)await post('/queue',{delete:ids});
    const queue=await (await fetch(base+'/queue',options)).json() as {queue_running?:unknown[][];queue_pending?:unknown[][]};
    // Comfy entries are [priority, prompt_id, graph, extra_data, outputs].
    const matches=(row:unknown[])=>typeof row[1]==='string'&&(ids.length?ids.includes(row[1]):
      (row[3] as {client_id?:string})?.client_id===clientId);
    const running=queue.queue_running?.find(matches);
    const interrupt=running?post('/interrupt',{prompt_id:running[1]}):undefined;
    if(!ids.length){
      const queued=queue.queue_pending?.filter(matches).map((row:unknown[])=>row[1]);
      if(queued?.length)await post('/queue',{delete:queued});
    }
    return (await interrupt)?.ok?1:0;
  }
  const work=stop().catch(()=>0).finally(()=>cancellations.delete(key));
  cancellations.set(key,work);
  return work;
}

async function run(port: number, graph: Fields, output: string, signal: AbortSignal, onQueued:(id:string)=>void,monitorClient?:string) {
  const base = 'http://127.0.0.1:' + port;
  const options = { signal, redirect: 'error' as const };
  const badResponse = 'ComfyUI 响应格式异常。';
  async function json(response: Response) {
    const data = await readLimited(response, 2 * MiB);
    try { return object(JSON.parse(data.toString('utf8'))); }
    catch { throw new ComfyBridgeError(badResponse); }
  }
  const clientId=monitorClient??randomUUID();
  let queuedId:string|undefined;
  try {
    // Never repeat a submission on transport errors. Only poll this exact job.
    const queued = await json(await fetch(base + '/prompt', {
      ...options, method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: graph,client_id:clientId }),
    }));
    const id = queued.prompt_id;
    check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(id), badResponse);
    queuedId=id;
    onQueued(id);
    for (;;) {
      const history = await json(await fetch(base + '/history/' + id, options));
      if (!Object.hasOwn(history, id)) {
        await delay(1000, undefined, { signal });
        continue;
      }
      const job = object(history[id], badResponse);
      if (job.status) {
        const status = object(job.status, badResponse);
        check(status.status_str !== 'error' && status.completed !== false, 'ComfyUI 工作流执行失败，请检查本机任务记录。');
      }
      const images = object(object(job.outputs, badImage)[output], badImage).images;
      check(Array.isArray(images) && images.length === 1, badImage);
      const { filename, subfolder = '', type } = object(images[0], badImage);
      check(typeof filename === 'string' && safePart(filename) && /\.(?:png|webp|jpe?g)$/i.test(filename)
        && typeof subfolder === 'string' && subfolder.length <= 512 && (!subfolder || subfolder.split(/[\\/]/).every(safePart))
        && (type === 'output' || type === 'temp'), badImage);
      // ComfyUI encodes the preview without the source PNG workflow metadata.
      const query = new URLSearchParams({ filename, subfolder, type, preview: 'webp;95' });
      const response = await fetch(base + '/view?' + query, options);
      const data = await readLimited(response, 12 * MiB);
      return { data, mime: imageMime(data, response.headers.get('content-type')) };
    }
  } catch(error) {
    if(signal.aborted)await cancelComfyPrompts(port,queuedId?[queuedId]:[],clientId);
    throw error;
  }
}

const inFlight = new Set<string>();

export async function renderComfyImage(root: string, input: ComfyRequest): Promise<ComfyImage> {
  const timeout = AbortSignal.timeout(600_000);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  let fallback = invalid;
  try {
    signal.throwIfAborted();
    const settings = config(root);
    const card = loadStyle(root, input.styleId, settings);
    check(input.expectedFingerprint === undefined || input.expectedFingerprint === card.style.fingerprint,
      '画风或配置已更新，请重新预览后再出图。');
    const positive = cleanNarrative(promptText(input.positive));
    const negative = promptText(input.negative ?? '');
    const seed = input.seed ?? randomInt(2 ** 32);
    check(positive && Number.isSafeInteger(seed) && seed >= 0, '请提供画面描述和有效的随机种子。');
    const extra=applyStylePolicy(card.extra,input.stylePolicy,card.terms,positive);
    card.pos.text = [positive,extra].filter(Boolean).join(', ');
    if (card.neg) card.neg.text = [negative, card.avoid].filter(Boolean).join(', ');
    card.sampling[card.seedKey] = seed;

    const canvas = samplerCanvas(card.graph,card.sampling,input.canvas);
    const key = createHash('sha256').update(JSON.stringify([card.style.fingerprint, card.pos.text, negative, seed, canvas])).digest('hex');
    check(!inFlight.has(key), '相同出图任务正在进行中。');
    inFlight.add(key);
    fallback = '请检查本机 ComfyUI 服务和任务记录，酒馆不会自动重发。';
    try {
      const link=card.sampling.negative;
      const staticEncoder=Array.isArray(link) ? card.graph[link[0]] as Fields|undefined : undefined;
      const actual=staticEncoder?.class_type==='CLIPTextEncode' ? (staticEncoder.inputs as Fields).text : undefined;
      const stage:ArtStage={stage:'single',canvas,status:'prepared',positive:String(card.pos.text),
        negative:typeof actual==='string'?actual:'',seed,
        ...(typeof card.sampling.denoise==='number'?{denoise:card.sampling.denoise}:{})};
      input.onStage?.({...stage});
      const result=await run(settings.port,card.graph,card.output,signal,id=>{
        stage.promptId=id;
        input.onStage?.({...stage,status:'queued'});
      },input.monitorClient);
      input.onStage?.({...stage,status:'done'});
      return {...result,seed,...(canvas?{canvas}:{})};
    }
    finally { inFlight.delete(key); }
  } catch (error) {
    if (signal.aborted) throw new ComfyBridgeError(timeout.aborted ? '等待出图超时，请核对 ComfyUI 任务记录。' : '已取消出图。');
    throw new ComfyBridgeError(reason(error, fallback));
  }
}
