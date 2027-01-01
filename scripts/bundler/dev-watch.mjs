import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const srcDir = path.join(projectRoot, 'src');

let appProcess = null;
let rebuildTimer = null;
let isBuilding = false;
let pendingRebuild = false;

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: 'inherit',
    });
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} ${args.join(' ')} exited with ${code}`));
      }
    });
  });
}

function stopAppProcess() {
  return new Promise((resolve) => {
    if (!appProcess) {
      resolve();
      return;
    }

    const proc = appProcess;
    appProcess = null;
    let hasExited = false;

    const forceKillTimer = setTimeout(() => {
      if (!hasExited) {
        proc.kill('SIGKILL');
      }
      resolve();
    }, 3000);
    forceKillTimer.unref();

    proc.once('exit', () => {
      hasExited = true;
      clearTimeout(forceKillTimer);
      resolve();
    });

    proc.kill('SIGTERM');
  });
}

function startAppProcess() {
  appProcess = spawn('node', ['dist/bundle/main.mjs'], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
  appProcess.on('exit', (code, signal) => {
    if (appProcess && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
      console.log(`Dev server exited (code=${code}, signal=${signal})`);
    }
  });
}

async function rebuildAndRestart() {
  if (isBuilding) {
    pendingRebuild = true;
    return;
  }

  isBuilding = true;
  try {
    await runCommand('node', ['scripts/bundler/bundle.mjs']);
    await stopAppProcess();
    startAppProcess();
  } catch (err) {
    console.error('Dev rebuild failed:', err.message);
  } finally {
    isBuilding = false;
    if (pendingRebuild) {
      pendingRebuild = false;
      void rebuildAndRestart();
    }
  }
}

function scheduleRebuild() {
  if (rebuildTimer) {
    clearTimeout(rebuildTimer);
  }
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    void rebuildAndRestart();
  }, 250);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void stopAppProcess().then(() => process.exit(0));
  });
}

fs.watch(srcDir, { recursive: true }, (_eventType, filename) => {
  if (filename && !filename.endsWith('.spec.ts')) {
    scheduleRebuild();
  }
});

void rebuildAndRestart();
