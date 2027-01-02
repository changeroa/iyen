// The role bots. Every hook and watch that lists them reads this. A role also needs its actor in the work database
// (work-db/README.md). bin/bot-overdue.mjs says when oracle-1 has a role that is not here.
export const ROLE_NAMES = {po: 'PO', pm: 'PM', plan: '기획', design: '디자인', dev: '개발', bd: 'BD'};
export const ROLES = Object.keys(ROLE_NAMES);
