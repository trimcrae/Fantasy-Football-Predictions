import { createTreeRunner } from './tree.mjs?v=20261205-conditional-odds';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
