import { createTreeRunner } from './tree.mjs?v=20261214-seed-consensus';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
