import { kstDay } from '../../runtime/kst.mjs';
// Up to three slots a day (12:00/15:00/18:00 KST). The job runs five minutes before each slot and takes the earliest
// pending item of the day whose slot starts by slotLimit ("HH:MM"). An item without a time is due all day.
const slot = item => `${item.date} ${item.time ?? ''}`;
const bySlot = (a, b) => slot(a).localeCompare(slot(b));

// `exclude` lists rounds ("YYYY-MM-DDTHH:MM") left to their replay.
export function pickReel(items, { date, slotLimit, anySlot = false, anyStatus = false, exclude = [] }) {
  const due = item => item.date === date && (anySlot || (item.time ?? '00:00') <= slotLimit) && !exclude.includes(`${date}T${item.time}`);
  const item = items.filter(i => due(i) && (anyStatus || i.status === 'pending')).sort(bySlot)[0];
  const next = item && items.filter(i => i !== item && i.status === 'pending' && slot(i) > slot(item)).sort(bySlot)[0];
  return { item, next };
}

const text = caption => (caption ?? '').replace(/\r\n/g, '\n').trim();
/** The account post that already carries this item: same caption, published on its day or later (KST). */
export function findPublished(media, item) {
  return media.find(m => text(m.caption) === text(item.caption) && kstDay(Date.parse(m.timestamp)) >= item.date);
}
