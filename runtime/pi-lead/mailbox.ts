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
 */
export class LeadMailbox {
  readonly epoch: number;
  private readonly send: (text: string) => void;
  private readonly userTexts: () => Iterable<string>;
  private readonly queued = new Set<string>();

  constructor(options: { epoch: number; send: (text: string) => void; userTexts: () => Iterable<string> }) {
    this.epoch = options.epoch;
    this.send = options.send;
    this.userTexts = options.userTexts;
  }

  receive({ eventId, epoch, text, reminder }: Delivery): Receipt {
    if (epoch !== this.epoch) return "refused";
    if (reminder && !this.queued.has(marker(eventId)) && this.logged(marker(eventId)))
      return this.once(reminderMarker(eventId, epoch, reminder.attempt), reminder.text);
    return this.once(marker(eventId), text);
  }

  private once(mark: string, text: string): Receipt {
    if (this.logged(mark)) {
      this.queued.delete(mark);
      return "persisted";
    }
    if (!this.queued.has(mark)) {
      this.send(`${mark}\n${text}`);
      this.queued.add(mark);
    }
    return "queued";
  }

  private logged(mark: string): boolean {
    const first = `${mark}\n`;
    for (const text of this.userTexts()) if (text.startsWith(first)) return true;
    return false;
  }
}
