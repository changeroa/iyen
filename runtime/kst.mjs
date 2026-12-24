const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul'});
/** The calendar day in Korea, as YYYY-MM-DD. */
export const kstDay=(at=Date.now())=>day.format(at);
