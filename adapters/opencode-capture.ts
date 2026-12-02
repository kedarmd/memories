import { spawn } from 'node:child_process';
import { Plugin } from '@opencode/plugin';

const capturePath = __MEMORIES_CAPTURE_PATH__;
const dataDir = __MEMORIES_CAPTURE_DATA_DIR__;

export default Plugin.define({
  id: 'memories-capture',
  setup(ctx) {
    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({
        signal: controller.signal,
        types: ['session.execution.succeeded'],
      })) {
        if (event.type !== 'session.execution.succeeded' || typeof event.data.sessionID !== 'string') continue;
        const sessionId = event.data.sessionID;
        const workspace = event.location?.directory ?? await ctx.session.get({ sessionID: sessionId })
          .then((session) => session.location?.directory)
          .catch(() => undefined);
        if (typeof workspace !== 'string') continue;
        await new Promise<void>((resolve) => {
          const child = spawn('node', ['--experimental-strip-types', capturePath, 'opencode-success', dataDir], {
            stdio: ['pipe', 'ignore', 'inherit'], timeout: 30_000,
          });
          child.stdin.on('error', () => {});
          child.once('error', () => {
            console.error('Memories capture worker could not start.');
            resolve();
          });
          child.once('close', (_code, signal) => {
            if (signal) console.error('Memories capture worker exited before reporting a receipt. Check the task briefing or use manual save.');
            resolve();
          });
          child.stdin.end(JSON.stringify({
            type: event.type, sessionId, workspace,
          }));
        });
      }
    })().catch(() => {
      if (!controller.signal.aborted) console.error('Memories capture subscription failed. Use manual save.');
    });
    return () => controller.abort();
  },
});
