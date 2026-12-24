import { request } from 'node:http';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

// Keep the usual browser origin whenever possible. Windows often reserves a
// whole range at once, so adjacent Vite ports are poor fallbacks.
const candidates = [5173, 15173, 25173, 35173];

export function runningWebPid(port: number): Promise<number | null> {
  return new Promise(resolve => {
    const req = request({ hostname: 'localhost', port, path: '/', method: 'HEAD',
      agent: false, signal: AbortSignal.timeout(1200) }, res => {
      res.resume();
      const marker = res.headers['x-jg-dev-web'];
      const match = typeof marker === 'string' && /^jiuguan-(\d+)$/.exec(marker);
      resolve(res.statusCode === 200 && match ? Number(match[1]) : null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
      else if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code ?? '')) resolve(true);
      else reject(error);
    });
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

export async function selectDevWebPort(ports = candidates): Promise<number> {
  let available: number | undefined;
  for (const port of ports) {
    if (await runningWebPid(port)) return port;
    if (!available && await canListen(port, '127.0.0.1') && await canListen(port, '::1')) available = port;
  }
  if (!available) throw new Error(`No available local Jiuguan web port among ${ports.join(', ')}`);
  return available;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--running') {
    for (const port of candidates) {
      const pid = await runningWebPid(port);
      if (pid) console.log(port, pid);
    }
  } else if (process.argv[2] === '--ready') {
    const port = Number(process.env.JG_DEV_WEB_PORT);
    if (!candidates.includes(port) || !await runningWebPid(port)) process.exitCode = 1;
  } else {
    console.log(await selectDevWebPort());
  }
}
