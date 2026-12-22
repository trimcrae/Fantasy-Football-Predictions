import { createTreeRunner } from './tree.mjs?v=20261222-league';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
