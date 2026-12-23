export type Delivery = { eventId: string; epoch: number; text: string };
export type Receipt = "queued" | "persisted" | "refused";

export const marker = (eventId: string): string => `[inbox ${eventId}]`;

/**
 * Hands inbox events to the running pi session. pi keeps a steered message in memory until the current tools finish,
 * so "queued" is not proof: the dispatcher asks again until the session log holds the event, and asking is harmless.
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

  receive({ eventId, epoch, text }: Delivery): Receipt {
    if (epoch !== this.epoch) return "refused";
    if (this.persisted(eventId)) {
      this.queued.delete(eventId);
      return "persisted";
    }
    if (!this.queued.has(eventId)) {
      this.send(`${marker(eventId)}\n${text}`);
      this.queued.add(eventId);
    }
    return "queued";
  }

  private persisted(eventId: string): boolean {
    const first = `${marker(eventId)}\n`;
    for (const text of this.userTexts()) if (text.startsWith(first)) return true;
    return false;
  }
}
