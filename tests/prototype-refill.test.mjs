import test from 'node:test';
import assert from 'node:assert/strict';
import {allowanceText, clockText, refillText} from '../prototype/refill.mjs';
import {nextFixedReset} from '../prototype/simulation-time.mjs';

const fixed = (period, offset) => ({method: 'fixed', amount: 80, period, offset});

test('daily reset summary uses the configured local clock rather than elapsed minutes', () => {
  const rule = fixed(1440, 240);
  assert.equal(allowanceText(rule), '80 minutes per day');
  assert.equal(refillText(rule), '4:00 AM local time');
  assert.equal(nextFixedReset(rule, new Date(2026, 11, 7, 3, 59).getTime()), new Date(2026, 11, 7, 4).getTime());
  assert.equal(clockText(0), 'Midnight');
  assert.equal(clockText(720), 'Noon');
  assert.equal(clockText(1439), '11:59 PM');
});

test('weekly clock uses the same Sunday origin as the simulator', () => {
  for (const [offset, summary, day, hour, minute] of [
    [0, 'Sunday at Midnight local time', 13, 0, 0],
    [1440 + 240, 'Monday at 4:00 AM local time', 7, 4, 0],
    [10079, 'Saturday at 11:59 PM local time', 12, 23, 59],
  ]) {
    const rule = fixed(10080, offset);
    assert.equal(refillText(rule), summary);
    assert.equal(nextFixedReset(rule, new Date(2026, 11, 7, 0).getTime()), new Date(2026, 11, day, hour, minute).getTime());
  }
});

test('incomplete clock edits and out-of-range offsets do not masquerade as valid resets', () => {
  for (const rule of [fixed(1440, null), fixed(1440, 1440), fixed(10080, 10080), fixed(60, 60), fixed(90, 90), fixed(90, 0.5)]) {
    assert.equal(refillText(rule), 'Choose a valid reset time');
  }
});

test('rolling and first-use durations use elapsed hours, not calendar resets', () => {
  const rule = {...fixed(1440, 240), method: 'rolling'};
  assert.match(allowanceText(rule), /24 hours/);
  assert.match(refillText(rule), /after 24 hours/);
  rule.method = 'anchored';
  assert.match(refillText(rule), /24 hours after first use/);
});

test('fractional allowances and 90-day budget periods have complete readable summaries', () => {
  const rule = {...fixed(129600, 60), amount: 2.5};
  assert.equal(allowanceText(rule), '2.5 minutes per 90 days');
  assert.equal(refillText(rule), 'Every 90 days on the local clock, shifted by 60 minutes');
  Object.assign(rule, {method: 'rolling', amount: .01});
  assert.equal(allowanceText(rule), '0.01 minutes in any 90 days');
  assert.equal(refillText(rule), 'Each minute returns after 90 days');
  rule.period = 129601;
  assert.equal(refillText(rule), 'Choose a window length');
});

test('classic aligned subhour periods do not claim to apply a civil offset',()=>{
  const rule={...fixed(30,15),legacyPeriod:true};
  const original=refillText(rule);
  assert.match(original,/classic alignment/);
  assert.doesNotMatch(original,/offset/);
  rule.period=120;
  assert.match(refillText(rule),/classic alignment, offset 15 minutes/);
  delete rule.legacyPeriod;
  assert.match(refillText(rule),/local clock, shifted by 15 minutes/);
});
