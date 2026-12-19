import { createTreeRunner } from './tree.mjs?v=20261219-exchanges';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
