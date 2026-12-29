import { createTreeRunner } from './tree.mjs?v=20261229-bracket';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
