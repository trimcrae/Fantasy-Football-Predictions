import test from 'node:test';
import assert from 'node:assert/strict';
import { selectableWeeks, selectedWeek } from '../week-selection.mjs';

const season = status => ({ currentWeek: 13, games: [
  { week: 13, status: 'final' }, { week: 13, status },
  { week: 14, status: 'scheduled' }, { week: 15, status: 'scheduled' },
  { week: 18, status: 'scheduled' },
] });

test('saved and linked past weeks advance after the last game finishes, even if snapshot metadata lags', () => {
  const live = season('in_progress');
  assert.equal(selectedWeek(live, 13), 13);
  assert.deepEqual(selectableWeeks(live), [13, 14, 15, 18]);
  const completed = season('final');
  assert.equal(selectedWeek(completed, 13), 14);
  assert.equal(selectedWeek(completed), 14);
  assert.deepEqual(selectableWeeks(completed), [14, 15, 18]);
});

test('future selections survive refreshes while missing or invalid weeks use the current week', () => {
  for (const data of [season('in_progress'), season('final')]) {
    assert.equal(selectedWeek(data, 15), 15);
    assert.equal(selectedWeek(data, 18), 18);
    for (const invalid of [0, 19, 14.5, null, NaN])
      assert.equal(selectedWeek(data, invalid), selectedWeek(data));
  }
});

test('a completed regular season settles on the final week', () => {
  const data = season('final');
  data.games.forEach(game => { game.status = 'final'; });
  assert.equal(selectedWeek(data, 13), 18);
  assert.deepEqual(selectableWeeks(data), [18]);
});
