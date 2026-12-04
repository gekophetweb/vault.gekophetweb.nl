import nodemailer, { type Transporter } from "nodemailer";
import type { Mailer } from "./mailer.js";

/** Sends through the SMTP server named by SMTP_URL (Mailpit in dev). */
export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;

  constructor(
    smtpUrl: string,
    private readonly from: string,
  ) {
    this.transport = nodemailer.createTransport(smtpUrl);
  }

  async send(to: string, subject: string, text: string): Promise<void> {
    await this.transport.sendMail({ from: this.from, to, subject, text });
  }
}
