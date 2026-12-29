import { sampleSeedFields } from './seed-fields.mjs?v=20261229-bracket';

self.onmessage = ({ data: request }) => {
  if (request?.type !== 'sample') return;
  const { requestId, data } = request;
  try {
    const sample = sampleSeedFields(data, request);
    self.postMessage({ type: 'sampled', requestId, sample }, [sample.draws.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', requestId, message: error.message });
  }
};
