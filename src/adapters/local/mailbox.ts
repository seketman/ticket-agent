import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { escapeHtml } from '../../core/html.js';
import type { Logger } from '../../logging/logger.js';
import type {
  ApprovalMailbox,
  Identity,
  IncomingReply,
  NotificationKind,
  Notifier,
  OutgoingMail,
  SentMail,
} from '../../core/ports.js';

/** The shape of a reply file; anything else is skipped. */
const incomingReplySchema = z.object({
  internetMessageId: z.string().min(1),
  conversationId: z.string().min(1),
  inReplyTo: z.array(z.string()),
  from: z.string(),
  subject: z.string(),
  uniqueBody: z.string(),
  receivedAt: z.string(),
  headers: z.record(z.string(), z.string()),
});

export interface LocalMailboxPaths {
  outbox: string;
  replies: string;
}

export function localMailboxPaths(dataRoot: string): LocalMailboxPaths {
  return { outbox: path.join(dataRoot, 'mailbox', 'outbox'), replies: path.join(dataRoot, 'mailbox', 'replies') };
}

/** Message id in the form a mail server would give, for a local message. */
const localMessageId = (id: string) => `<${id}@ticket-agent.local>`;

/** `<ISO time>-<id>`, with the characters Windows file names refuse replaced: files sort by time. */
const timestampedName = (isoTime: string, id: string) => `${isoTime.replace(/[:.]/g, '-')}-${id}`;

interface StoredMessage {
  internetMessageId: string;
  conversationId: string;
  subject: string;
  sentAt: string;
  kind?: NotificationKind | 'gate';
}

/**
 * File-based mailbox for running without Microsoft Graph. Every email the
 * agent would send becomes `outbox/<time>-<id>.html` (open it in a browser)
 * plus a `.json` with its ids. The owner answers with the `reply` command,
 * which writes `replies/<time>-<id>.json` as an email client would: In-Reply-To the
 * gate email, same conversation, the gate subject with its token. Replies then
 * go through the same validation as real mail.
 */
export class LocalMailbox implements ApprovalMailbox, Notifier {
  /** Reply files already logged as invalid, so a bad file is reported once, not every tick. */
  private readonly invalid = new Set<string>();

  constructor(
    private readonly paths: LocalMailboxPaths,
    private readonly ownerEmail: string,
    private readonly logger: Pick<Logger, 'info' | 'warn'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async whoAmI(): Promise<Identity> {
    // The files live in the owner's own data directory: the mailbox is the owner's by construction.
    return { uniqueName: this.ownerEmail };
  }

  async sendToOwner(mail: OutgoingMail): Promise<SentMail> {
    return this.write(mail.subject, mail.body, 'gate');
  }

  async notify(kind: NotificationKind, subject: string, body: string): Promise<void> {
    this.write(subject, body, kind);
  }

  async listReplies(conversationId: string, since: string): Promise<IncomingReply[]> {
    let files: string[];
    try {
      files = readdirSync(this.paths.replies).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const replies: IncomingReply[] = [];
    for (const f of files.sort()) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path.join(this.paths.replies, f), 'utf8'));
      } catch {
        raw = undefined;
      }
      const parsed = incomingReplySchema.safeParse(raw);
      if (!parsed.success) {
        // Half-written or hand-edited file: skipped, like unreadable mail, and logged once.
        if (!this.invalid.has(f)) {
          this.invalid.add(f);
          this.logger.warn('mailbox.local-reply-invalid', { file: f });
        }
        continue;
      }
      const reply = parsed.data;
      if (reply.conversationId === conversationId && reply.receivedAt >= since) replies.push(reply);
    }
    return replies;
  }

  async searchThreads(): Promise<Array<{ subject: string; preview: string; url: string }>> {
    return []; // No real mailbox to search.
  }

  private write(subject: string, body: string, kind: StoredMessage['kind']): SentMail {
    mkdirSync(this.paths.outbox, { recursive: true });
    const id = randomUUID();
    const sentAt = this.now().toISOString();
    const stored: StoredMessage = { internetMessageId: localMessageId(id), conversationId: id, subject, sentAt, kind };
    const base = path.join(this.paths.outbox, timestampedName(sentAt, id));
    writeFileSync(`${base}.html`, `<!doctype html><meta charset="utf-8"><title>${escapeHtml(subject)}</title>\n<h3>${escapeHtml(subject)}</h3>\n${body}\n`, 'utf8');
    writeFileSync(`${base}.json`, JSON.stringify(stored, null, 2), 'utf8');
    this.logger.info('mailbox.local-sent', { kind, file: `${base}.html` });
    return { internetMessageId: stored.internetMessageId, conversationId: stored.conversationId };
  }
}

/** Writes the owner's reply to a gate, as their email client would. Used by the `reply` command. */
export function writeLocalReply(
  paths: LocalMailboxPaths,
  gate: { gateMessageId: string; conversationId: string; subject: string },
  from: string,
  text: string,
  now = new Date(),
): IncomingReply {
  mkdirSync(paths.replies, { recursive: true });
  const id = randomUUID();
  const reply: IncomingReply = {
    internetMessageId: localMessageId(id),
    conversationId: gate.conversationId,
    inReplyTo: [gate.gateMessageId],
    from,
    subject: `RE: ${gate.subject}`,
    uniqueBody: text,
    receivedAt: now.toISOString(),
    headers: {},
  };
  writeFileSync(path.join(paths.replies, `${timestampedName(now.toISOString(), id)}.json`), JSON.stringify(reply, null, 2), 'utf8');
  return reply;
}
