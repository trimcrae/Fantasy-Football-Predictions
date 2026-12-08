import { createTreeRunner } from './tree.mjs?v=20261207-published-paths';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
