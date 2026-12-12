import { parentPort } from 'node:worker_threads';
import { buildPreview } from './diff.js';

parentPort.on('message', (plan) => {
  parentPort.postMessage(buildPreview(plan));
});
