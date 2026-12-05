import { createTreeRunner } from './tree.mjs?v=20261205-market-tree';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
