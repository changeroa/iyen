export type Delivery = {
  eventId: string;
  epoch: number;
  text: string;
  reminder?: { attempt: number; text: string };
};
export type Receipt = "queued" | "persisted" | "refused";

export const marker = (eventId: string): string => `[inbox ${eventId}]`;
const reminderMarker = (eventId: string, epoch: number, attempt: number): string =>
  `[inbox-reminder ${eventId} ${epoch}.${attempt}]`;

/**
 * Hands inbox events to the running pi session. pi keeps a steered message in memory until the current tools finish,
 * so "queued" is not proof: the dispatcher asks again until the session log holds the event, and asking is harmless.
 *
 * An event the log already holds is never sent again, but a restarted lead, or one that never accepted it, needs a push
 * to go on. For those the dispatcher adds `reminder`, sent once per attempt.
 *
 * Escape in the lead's window empties pi's memory queue. A message that is still not in the log on the second ask
 * while pi has nothing left to do was lost that way and is sent again.
 */
export class LeadMailbox {
  readonly epoch: number;
  private readonly send: (text: string) => void;
  private readonly userTexts: () => Iterable<string>;
  private readonly idle: () => boolean;
  /** Marks sent but not in the log yet, with how often pi was asked about them while it was idle. */
  private readonly queued = new Map<string, number>();
  /** The attempt each item's full text answers. A later attempt is news to the lead even though the log holds the item. */
  private readonly given = new Map<string, number>();

  constructor(options: {
    epoch: number;
    send: (text: string) => void;
    userTexts: () => Iterable<string>;
    idle: () => boolean;
  }) {
    this.epoch = options.epoch;
    this.send = options.send;
    this.userTexts = options.userTexts;
    this.idle = options.idle;
  }

  receive({ eventId, epoch, text, reminder }: Delivery): Receipt {
    if (epoch !== this.epoch) return "refused";
    const mark = marker(eventId);
    if (!this.logged(mark)) this.given.set(eventId, reminder?.attempt ?? 0);
    else if (reminder && reminder.attempt !== this.given.get(eventId)) {
      this.queued.delete(mark);
      return this.once(reminderMarker(eventId, epoch, reminder.attempt), reminder.text);
    }
    return this.once(mark, text);
  }

  private once(mark: string, text: string): Receipt {
    if (this.logged(mark)) {
      this.queued.delete(mark);
      return "persisted";
    }
    const idleAsks = this.queued.get(mark);
    if (idleAsks === undefined || (idleAsks > 0 && this.idle())) {
      this.queued.set(mark, 0);
      this.send(`${mark}\n${text}`);
    } else this.queued.set(mark, this.idle() ? 1 : 0);
    return "queued";
  }

  private logged(mark: string): boolean {
    const first = `${mark}\n`;
    for (const text of this.userTexts()) if (text.startsWith(first)) return true;
    return false;
  }
}
