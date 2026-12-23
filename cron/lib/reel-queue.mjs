// Up to three slots a day (12:00/15:00/18:00 KST). The job runs five minutes before each slot and takes the earliest
// pending item of the day whose slot starts by slotLimit ("HH:MM"). An item without a time is due all day.
const slot = item => `${item.date} ${item.time ?? ''}`;
const bySlot = (a, b) => slot(a).localeCompare(slot(b));

export function pickReel(items, { date, slotLimit, anySlot = false, anyStatus = false }) {
  const due = item => item.date === date && (anySlot || (item.time ?? '00:00') <= slotLimit);
  const item = items.filter(i => due(i) && (anyStatus || i.status === 'pending')).sort(bySlot)[0];
  const next = item && items.filter(i => i !== item && i.status === 'pending' && slot(i) > slot(item)).sort(bySlot)[0];
  return { item, next };
}
