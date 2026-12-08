import { createTreeRunner } from './tree.mjs?v=20261207-first-seed-precomputed';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
