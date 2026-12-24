import { execFile, spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ArtServiceState } from '../../packages/core/public/art.ts';

export type ComfyStatus = ArtServiceState;
export class ComfyServiceError extends Error {}
type Launcher = { cwd: string; python: string; argv: string[] };
type Config = { port: number; launcher?: Launcher };
type Child = { pid: number; alive(): boolean; stop(): Promise<boolean> };
type Host = {
  launch(launcher: Launcher): Child;
  ownsListener(pid: number, port: number): Promise<boolean>;
};
const disabled = '画风库未启用，请先在本地配置中开启。';
const badConfig = '请核对本地画风库配置和端口。';
const noLauncher = '请先自行启动 ComfyUI，或在本地配置 comfyRoot 和 python 的绝对路径。';
const unavailable = '无法核实本机 ComfyUI 服务和队列状态，请检查端口或稍后重试。';
const busy = '配图或服务操作正在进行中，请在空闲时重试。';
const external = '无法确认这是本次酒馆启动的 ComfyUI，已保留服务。空闲时可单独释放显存。';
const noGpu = 'ComfyUI 未报告可用的 GPU，请检查本地运行环境。';
const launchFailed = 'ComfyUI 未能启动，请检查本机 Python、GPU 和依赖。';
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ComfyServiceError(message);
}
function reason(error: unknown) {
  return error instanceof ComfyServiceError ? error.message : unavailable;
}
function local(path: unknown, folder: boolean) {
  check(typeof path === 'string' && isAbsolute(path) && !/^[\\/]{2}/.test(path), badConfig);
  const file = resolve(path);
  const stat = lstatSync(file);
  check((folder ? stat.isDirectory() : stat.isFile()) && !relative(file, realpathSync.native(file)), badConfig);
  return file;
}
function config(root: string): Config {
  try {
    const path = join(local(resolve(root), true), 'config.json');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    check(stat, disabled);
    check(stat.nlink === 1 && stat.size <= 16384, badConfig);
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(local(path, false)));
    const { enabled, port = 8188, comfyRoot, python } = JSON.parse(raw);
    check(enabled === true, disabled);
    check(Number.isInteger(port) && port >= 1024 && port <= 65535, badConfig);
    // Paths come only from the operator's local config, never from an API payload.
    // A manually started service doesn't require a launcher.
    if (comfyRoot && python) {
      try {
        const cwd = local(comfyRoot, true);
        const executable = local(python, false);
        check(/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(executable)), noLauncher);
        // Do not run an unrelated project's main.py if the operator picked the wrong directory.
        local(join(cwd, 'server.py'), false);
        local(join(cwd, 'comfy', 'cli_args.py'), false);
        const argv = [local(join(cwd, 'main.py'), false), '--listen', '127.0.0.1', '--port', String(port), '--disable-auto-launch'];
        if(lstatSync(join(executable,'../Lib/site-packages/sageattention/__init__.py'),{throwIfNoEntry:false}) &&
          readFileSync(join(cwd,'comfy/cli_args.py'),'utf8').includes('--use-sage-attention'))argv.push('--use-sage-attention');
        return { port, launcher: { cwd, python: executable, argv } };
      } catch { /* A bad launcher must not prevent reuse of an existing service. */ }
    }
    return { port };
  } catch (error) {
    if (error instanceof ComfyServiceError) throw error;
    throw new ComfyServiceError(badConfig);
  }
}

const localHost: Host = {
  launch({ cwd, python, argv }) {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot','WINDIR','PATH','PATHEXT','TEMP','TMP','HOME','USERPROFILE','APPDATA',
      'LOCALAPPDATA','PROGRAMDATA','ProgramFiles','COMSPEC','CUDA_PATH','CUDA_VISIBLE_DEVICES','NUMBER_OF_PROCESSORS']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn(python, ['-X', 'utf8', '-s', ...argv], {
      cwd, env, shell: false, windowsHide: true, stdio: 'ignore',
    });
    let failed = false;
    child.on('error', () => { failed = true; });
    child.unref();
    const pid = child.pid;
    check(pid, launchFailed);
    const alive = () => !failed && child.exitCode === null && child.signalCode === null;
    return {
      pid, alive,
      async stop() {
        // Signal this retained child handle only. Never signal a pid discovered by a port scan.
        if (!alive() || !child.kill('SIGTERM')) return false;
        for (let i = 0; i < 50 && alive(); i++) await delay(100);
        return child.exitCode !== null || child.signalCode !== null;
      },
    };
  },
  async ownsListener(pid, port) {
    if (process.platform !== 'win32' || !process.env.SystemRoot) return false;
    try {
      const tool = join(process.env.SystemRoot, 'System32', 'netstat.exe');
      const { stdout } = await promisify(execFile)(tool, ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 2500 });
      const rows = stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(
        ([proto, addr, remote]) => proto === 'TCP' && addr === '127.0.0.1:' + port && remote === '0.0.0.0:0');
      return rows.length === 1 && rows[0]?.[4] === String(pid);
    } catch { return false; }
  },
};

// Use a fixed loopback destination, no proxies, redirects or response text in errors.
function call(port: number, path: '/system_stats' | '/prompt' | '/free'): Promise<unknown> {
  const free = path === '/free';
  return new Promise((accept, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method: free ? 'POST' : 'GET', agent: false,
      signal: AbortSignal.timeout(3500), headers: free ? { 'Content-Type': 'application/json' } : {},
    }, res => {
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new ComfyServiceError(unavailable));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 128 * 1024) res.destroy(new ComfyServiceError(unavailable));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { accept(free ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new ComfyServiceError(unavailable)); }
      });
    });
    req.on('error', reject);
    req.end(free ? JSON.stringify({ unload_models: true, free_memory: true }) : undefined);
  });
}

// /prompt counts running + pending without returning other users' workflows.
async function queueBusy(port: number) {
  const data = await call(port, '/prompt') as { exec_info?: { queue_remaining?: number } };
  const count = data?.exec_info?.queue_remaining;
  check(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0, unavailable);
  return count > 0;
}
type Stats = {
  system?: { comfyui_version?: string; argv?: string[] };
  devices?: { type?: string; vram_total?: number; vram_free?: number }[];
};
const offline = { online: false, managed: false, gpu: false, busy: false, canStart: false };

export class ComfyService {
  private renders = 0;
  private changing = false;
  private owned?: { child: Child; port: number; argv: string[] };
  constructor(private readonly root: string, private readonly host: Host = localHost) {}

  async withRender<T>(task: () => Promise<T>): Promise<T> {
    check(!this.changing, busy);
    this.renders++;
    try { return await task(); }
    finally { this.renders--; }
  }

  private async inspect({ port, launcher }: Config): Promise<ComfyStatus> {
    let data: Stats;
    try { data = await call(port, '/system_stats') as Stats; }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ECONNREFUSED') throw error;
      return { ...offline, enabled: true, canStart: !!launcher && !this.owned?.child.alive(),
        reason: launcher ? 'ComfyUI 尚未就绪。' : noLauncher };
    }
    const device = data?.devices?.[0];
    check(typeof data?.system?.comfyui_version === 'string' && typeof device?.type === 'string', unavailable);
    const gpu = ['cuda', 'xpu', 'mps', 'hip'].includes(device.type);
    const owned = this.owned;
    const managed = !!owned && owned.port === port && owned.child.alive()
      && JSON.stringify(data.system.argv) === JSON.stringify(owned.argv)
      && await this.host.ownsListener(owned.child.pid, port) && owned.child.alive();
    const state: ComfyStatus = { enabled: true, online: true, managed, gpu, busy: await queueBusy(port), canStart: false };
    if (!gpu) state.reason = noGpu;
    else if (typeof device.vram_total === 'number' && typeof device.vram_free === 'number'
      && Number.isSafeInteger(device.vram_total) && Number.isSafeInteger(device.vram_free)
      && device.vram_free >= 0 && device.vram_total >= device.vram_free) {
      state.totalMiB = Math.floor(device.vram_total / (1024 * 1024));
      state.freeMiB = Math.floor(device.vram_free / (1024 * 1024));
    }
    return state;
  }

  async status(): Promise<ComfyStatus> {
    let enabled = false;
    try {
      const settings = config(this.root);
      enabled = true;
      const state = await this.inspect(settings);
      return { ...state, busy: state.busy || this.changing || this.renders > 0 };
    } catch (error) { return { ...offline, enabled, busy: enabled, reason: reason(error) }; }
  }

  private async start(settings: Config): Promise<ComfyStatus> {
    const state = await this.inspect(settings);
    if (state.online) {
      check(state.gpu, noGpu);
      return { ...state, notice: state.managed ? 'ComfyUI 已就绪。' : '已复用本机 ComfyUI，服务仍由原启动方管理。' };
    }
    const { launcher, port } = settings;
    check(launcher, noLauncher);
    check(state.canStart, '已有酒馆启动的 ComfyUI 进程，请稍后查看状态。');
    let child: Child;
    try { child = this.host.launch(launcher); }
    catch { throw new ComfyServiceError(launchFailed); }
    this.owned = { child, port, argv: launcher.argv };
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      check(child.alive(), launchFailed);
      const next = await this.inspect(settings);
      if (next.online) {
        check(next.gpu, noGpu);
        return { ...next, notice: next.managed ? '已启动本机 ComfyUI。' : '本机 ComfyUI 已就绪，未核实进程归属，已禁用停止服务。' };
      }
      await delay(1000);
    }
    throw new ComfyServiceError('启动等待超时，进程可能仍在加载，请稍后刷新状态。');
  }

  async command(action: 'start' | 'free' | 'stop'): Promise<ComfyStatus> {
    check(!this.changing && !this.renders, busy);
    this.changing = true;
    try {
      const settings = config(this.root);
      if (action === 'start') return await this.start(settings);
      check(action === 'free' || action === 'stop', '未知的服务操作。');
      const state = await this.inspect(settings);
      check(state.online, 'ComfyUI 尚未启动。');
      check(!state.busy, busy);
      if (action === 'free') {
        check(!await queueBusy(settings.port), busy);
        await call(settings.port, '/free');
        return { ...state, notice: '已请求 ComfyUI 卸载模型并释放显存，实际用量请稍后刷新。' };
      }
      check(state.managed && this.owned, external);
      const latest = await this.inspect(settings);
      check(latest.managed && this.owned.child.alive(), external);
      check(!latest.busy, busy);
      check(await this.owned.child.stop(), '未确认 ComfyUI 进程退出，请刷新状态。');
      this.owned = undefined;
      return { ...offline, enabled: true, canStart: !!settings.launcher, notice: '已停止本次酒馆启动的 ComfyUI。' };
    } catch (error) { throw new ComfyServiceError(reason(error)); }
    finally { this.changing = false; }
  }
}

type Meter=import('../../packages/core/public/video.ts').GpuMeter;
let meter:{port:number;at:number;result:Promise<Meter>}|undefined;
export function gpuMeter(port:number):Promise<Meter>{
  if(meter?.port===port&&Date.now()-meter.at<1500)return meter.result;
  const result=Promise.allSettled([call(port,'/system_stats'),call(port,'/prompt')]).then(([stats,pending])=>{
    const rows=stats.status==='fulfilled'?(stats.value as Stats)?.devices:undefined;
    const devices:Meter['devices']=[];
    if(Array.isArray(rows))for(const [index,d] of rows.entries()){
      const total=d?.vram_total,free=d?.vram_free;
      if(!['cuda','hip','xpu','mps'].includes(d?.type??'')||
        typeof total!=='number'||typeof free!=='number'||!Number.isSafeInteger(total)||!Number.isSafeInteger(free)||total<=0||free<0||free>total)continue;
      const totalMiB=Math.floor(total/1048576),freeMiB=Math.floor(free/1048576);
      devices.push({index,totalMiB,freeMiB,usedMiB:totalMiB-freeMiB});
    }
    const queue=pending.status==='fulfilled'?(pending.value as {exec_info?:{queue_remaining?:number}})?.exec_info?.queue_remaining:undefined;
    return {online:Array.isArray(rows),devices,at:Date.now(),queue:typeof queue==='number'&&Number.isSafeInteger(queue)&&queue>=0?queue:undefined};
  });
  meter={port,at:Date.now(),result};
  return result;
}
