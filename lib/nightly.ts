// The public demo starts over every night (owner decision Q131 C): one walk
// is shared by every visitor, so what one typed should not stay on the page
// for the next day's. 03:00 on the Riga clock, the day's quietest hour.

const DAY_MS = 24 * 60 * 60 * 1000;

// The wall-clock time of day in `timeZone`, in ms since its midnight.
function timeOfDay(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  return ((n('hour') * 60 + n('minute')) * 60 + n('second')) * 1000 + (at % 1000);
}

// How long until `hour`:00 on `timeZone`'s clock. On the two nights a year the
// clock moves, the run is an hour early or late; nothing depends on the hour.
export function msUntilNext(hour: number, timeZone: string, now: number): number {
  const wait = (hour * 60 * 60 * 1000 - timeOfDay(now, timeZone) + DAY_MS) % DAY_MS;
  return wait === 0 ? DAY_MS : wait;
}

// Runs `startOver` at every next `hour`:00 in `timeZone` until stopped. A run
// that fails is logged and tried again the next night.
export function scheduleNightly(startOver: () => Promise<void>, options: { hour?: number; timeZone?: string; now?: () => number } = {}): () => void {
  const hour = options.hour ?? 3;
  const timeZone = options.timeZone ?? 'Europe/Riga';
  const now = options.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  const arm = () => {
    timer = setTimeout(async () => {
      try {
        await startOver();
        console.log('Nightly start over: done');
      } catch (err) {
        console.error('Nightly start over failed; trying again tomorrow:', err instanceof Error ? err.message : err);
      }
      arm();
    }, msUntilNext(hour, timeZone, now()));
    timer.unref();
  };
  arm();
  return () => { if (timer) clearTimeout(timer); };
}
