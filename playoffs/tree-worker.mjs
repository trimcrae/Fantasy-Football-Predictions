import { createTreeRunner } from './tree.mjs?v=20261205-precomputed-paths';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
