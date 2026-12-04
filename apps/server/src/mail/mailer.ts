export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

export type SentMail = { to: string; subject: string; text: string };

/** In-memory mailer for tests: records every message. */
export class MemoryMailer implements Mailer {
  readonly sent: SentMail[] = [];

  async send(to: string, subject: string, text: string): Promise<void> {
    this.sent.push({ to, subject, text });
  }
}
