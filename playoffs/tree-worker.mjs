import { createTreeRunner } from './tree.mjs?v=20261219-race';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
