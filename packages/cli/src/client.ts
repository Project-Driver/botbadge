import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { locations } from './paths.js';
import type { Request } from './signer.js';

export type SignerClient = <T>(request: Request) => Promise<T>;
export function connect<T>(socket: string, request: Request): Promise<T> {
  return new Promise((resolve, reject) => {
    const connection = net.createConnection(socket);
    let input = '';
    connection.setEncoding('utf8');
    connection.setTimeout(120_000, () => connection.destroy(new Error('Signer timed out')));
    connection.on('error', reject);
    connection.on('connect', () => connection.write(JSON.stringify(request) + '\n'));
    connection.on('data', chunk => { input += chunk; });
    connection.on('end', () => {
      try {
        const response = JSON.parse(input);
        if (!response.ok) reject(new Error(response.error));
        else resolve(response.result as T);
      } catch { reject(new Error('Invalid signer response')); }
    });
  });
}
export const askSigner: SignerClient = async <T>(request: Request): Promise<T> => {
  const { socket } = locations();
  try { return await connect<T>(socket, request); }
  catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url)), 'signer'], { detached: true, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    await delay(100);
    try { return await connect<T>(socket, request); }
    catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
  }
  throw new Error('Could not start botplate signer');
};
