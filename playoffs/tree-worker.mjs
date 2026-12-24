import { createTreeRunner } from './tree.mjs?v=20261224-range';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
