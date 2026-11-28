import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import localtunnel from 'localtunnel';

const projectDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(projectDirectory, 'backend.mjs');
let tunnel;
let backend;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (backend && backend.exitCode === null) backend.kill(signal);
  if (tunnel) tunnel.close();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => shutdown(signal));
}

try {
  tunnel = await localtunnel({ port: Number(process.env.PORT || 3000), local_host: '127.0.0.1' });
  const serverOrigin = new URL(tunnel.url).origin;
  console.log(`Application backend address: ${serverOrigin}`);
  console.log('Keep this window open while participants use the desktop app.');

  backend = spawn(process.execPath, [serverPath], {
    cwd: projectDirectory,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(process.env.PORT || 3000),
      APP_ORIGIN: serverOrigin
    },
    stdio: 'inherit'
  });

  backend.once('error', error => {
    console.error('Could not start the application backend:', error.message);
    shutdown();
  });

  backend.once('exit', async code => {
    if (!shuttingDown) await shutdown();
    process.exitCode = code || 0;
  });
} catch (error) {
  console.error('Could not start the public application connection:', error.message);
  await shutdown();
  process.exitCode = 1;
}
