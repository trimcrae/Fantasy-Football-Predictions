import { createSimulator } from './engine.mjs';

// A fresh worker owns each scenario so superseded simulations can be cancelled immediately.
self.onmessage = async ({ data: message }) => {
  const { data, picks, focusTeam, iterations = 20000, seed = 20261205, baselineNeeded = true } = message;
  const noPicks = Object.keys(picks || {}).length === 0;
  const run = async (stage, fixedPicks) => {
    const simulator = createSimulator(data, { picks: fixedPicks, focusTeam, seed });
    let result;
    for (let completed = 0; completed < iterations;) {
      const count = Math.min(1000, iterations - completed);
      result = simulator.run(count);
      completed += count;
      self.postMessage({ type: 'progress', stage, result, completed, total: iterations, noPicks });
      // Yield between batches so the browser can service worker lifecycle messages.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return result;
  };
  try {
    if (baselineNeeded && !noPicks) await run('baseline', {});
    await run('scenario', picks || {});
    self.postMessage({ type: 'complete' });
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
