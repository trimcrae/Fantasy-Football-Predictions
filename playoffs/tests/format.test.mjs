import test from 'node:test';
import assert from 'node:assert/strict';
import { probabilityInterval } from '../precision.mjs';
import { formatPercent, formatPercentInterval, formatPoints, formatPointsInterval,
  formatOneIn, formatLikelihood, formatPercentText } from '../format.mjs';

test('probabilities use whole percentages and preserve rare tails', () => {
  assert.equal(formatPercent(.773), '77%');
  assert.equal(formatPercent(.212), '21%');
  assert.equal(formatPercent(.999977), '>99%');
  assert.equal(formatPercent(.99956), '>99%');
  assert.equal(formatPercent(.000001), '<1%');
  assert.equal(formatPercent(.01), '1%');
  assert.equal(formatPercent(.99), '99%');
  assert.equal(formatPercent(.773, { suffix: false }), '77');
  assert.equal(formatPercent(NaN), '—');
});

test('zero/all samples keep honest bounds, including small sample counts', () => {
  assert.equal(formatPercent(0, { samples: 20000 }), '<1%');
  assert.equal(formatPercent(1, { samples: 20000 }), '>99%');
  assert.equal(formatPercent(0, { samples: 1 }), '<80%');
  assert.equal(formatPercent(1, { samples: 1 }), '>20%');
  assert.equal(formatPercent(0), '<1%');
  assert.equal(formatPercent(1), '>99%');
  assert.equal(formatPercent(0, { exact: true }), '0%');
  assert.equal(formatPercent(1, { exact: true }), '100%');
  assert.equal(formatPercent(.99999, { exact: true }), '>99%');
  assert.equal(formatPercent(0, { samples: 20000, interval: { low: 0, high: .3 } }), '<30%');
  assert.equal(formatPercent(1, { samples: 20000, interval: { low: .8, high: 1 } }), '>80%');
});

test('whole-percent intervals round outward and avoid collapsed-looking ranges', () => {
  assert.equal(formatPercentInterval({ low: .7712, high: .778 }), '77–78%');
  assert.equal(formatPercentInterval({ low: .499, high: .501 }), '49–51%');
  assert.equal(formatPercentInterval({ low: .5, high: .5 }), 'about 50%');
  assert.equal(formatPercentInterval(probabilityInterval(0, 20000)), '<1%');
  assert.equal(formatPercentInterval(probabilityInterval(1, 20000)), '>99%');
  assert.equal(formatPercentInterval({ low: 0, high: 1 }), '0–100%');
  assert.equal(formatPercentInterval(null), '—');
  for (let k = 1; k < 1000; k++) {
    const interval = probabilityInterval(k / 1000, 1000);
    const text = formatPercentInterval(interval);
    if (!text.includes('–')) continue;
    const [low, high] = text.replace('%', '').split('–').map(Number);
    assert.ok(low / 100 <= interval.low + 1e-12);
    assert.ok(high / 100 >= interval.high - 1e-12);
  }
});

test('swings and difference intervals use whole percentage points', () => {
  assert.equal(formatPoints(.143), '+14 pp');
  assert.equal(formatPoints(-.146), '−15 pp');
  assert.equal(formatPoints(.003), '+<1 pp');
  assert.equal(formatPoints(-.003), '−<1 pp');
  assert.equal(formatPoints(.003, { signed: false, suffix: false }), '<1');
  assert.equal(formatPoints(0), '0 pp');
  assert.equal(formatPointsInterval({ low: -.002, high: .004 }), '−1 to +1 pp');
  assert.equal(formatPointsInterval({ low: .112, high: .129 }), '+11 to +13 pp');
});

test('rare paths retain integer one-in-N odds without decimal percentages', () => {
  assert.equal(formatLikelihood(1), '100%');
  assert.equal(formatLikelihood(0), '0% in model');
  assert.equal(formatLikelihood(.000000001), '<1% (about 1 in 1,000,000,000)');
  assert.equal(formatOneIn(.003), 'About 1 in 333');
  assert.equal(formatOneIn(.4), '');
  for (const p of [.999999, .773, .212, .009, 1e-9, 1e-24, Number.MIN_VALUE]) {
    assert.doesNotMatch(formatLikelihood(p), /\d\.\d+\s*%/);
    if (p < .01) assert.match(formatLikelihood(p), /<1%.*1 in /);
  }
});

test('provider descriptions round percentages without changing prices or timestamps', () => {
  assert.equal(formatPercentText('A modeled 0.33571% tie; contract pays $0.50. Checked 17:37:37Z.'),
    'A modeled <1% tie; contract pays $0.50. Checked 17:37:37Z.');
  assert.equal(formatPercentText('Range <0.04% or >99.91%.'), 'Range <1% or >99%.');
  assert.equal(formatPercentText('Home chance 77.3%, away 21.2%.'), 'Home chance 77%, away 21%.');
  assert.equal(formatPercentText('Rare <0.123%; favored 99.95%.'), 'Rare <1%; favored >99%.');
});
