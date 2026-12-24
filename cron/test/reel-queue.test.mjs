import {expect, test} from 'bun:test';
import {pickReel} from '../lib/reel-queue.mjs';

const date = '2026-01-02';
const day = ['12:00', '15:00', '18:00'].map(time => ({date, time, status: 'pending'}));
const tomorrow = {date: '2026-01-03', time: '12:00', status: 'pending'};

test('each of the three runs posts its own slot and names the one after it', () => {
  const items = [tomorrow, ...day].map(item => ({...item}));
  const posted = [];
  for (const slotLimit of ['12:10', '15:10', '18:10']) {
    const {item, next} = pickReel(items, {date, slotLimit});
    posted.push([item.time, next.date, next.time]);
    item.status = 'posted';
  }
  expect(posted).toEqual([['12:00', date, '15:00'], ['15:00', date, '18:00'], ['18:00', '2026-01-03', '12:00']]);
  expect(pickReel(items, {date, slotLimit: '18:10'}).item).toBeUndefined();
});

test('an item whose publishing was cut off is not picked again', () => {
  const items = [{...day[0], status: 'publishing'}, day[1]];
  expect(pickReel(items, {date, slotLimit: '12:10'}).item).toBeUndefined();
  expect(pickReel(items, {date, slotLimit: '15:10'}).item.time).toBe('15:00');
});

test('a slot that has not come yet waits, and a missed one is caught up by the next run', () => {
  expect(pickReel(day, {date, slotLimit: '11:30'}).item).toBeUndefined();
  expect(pickReel(day, {date, slotLimit: '15:10'}).item.time).toBe('12:00');
});
