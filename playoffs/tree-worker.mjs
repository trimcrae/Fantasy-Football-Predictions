import { createTreeRunner } from './tree.mjs?v=20261206-conference-host';

const runner = createTreeRunner(message => self.postMessage(message));
self.onmessage = ({ data }) => runner.handle(data);
