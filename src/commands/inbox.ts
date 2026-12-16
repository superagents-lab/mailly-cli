import { promises as fs } from 'node:fs';
import { basename, resolve as resolvePath } from 'node:path';
import type { Command } from 'commander';
import { resolveAuth } from '../config.js';
import {
  MaillyClient,
  type InboxBodyFormat,
  type InboxListOptions,
  type InboxMessage,
  type InboxWebhookConfig,
  type InboxWebhookEndpoint,
  type InboxWebhookTestResult,
} from '../client.js';
import { addMailSearchOptions } from '../search.js';
import { getOutputFormat, info, printJSON, printTable, success, warn } from '../output.js';
import { loadEmailAttachments } from '../attachments.js';
import { collectAddresses } from '../addresses.js';
import { addWaitCommand } from './wait.js';
import { addDeliveryOptions, deliveryInputFrom, printDeliverySettings, registerDeliveryLog, type DeliveryOptions } from './inboxWebhookDelivery.js';

const INBOX_BODY_FORMATS = ['text', 'markdown', 'html'] as const;

function parseInboxBodyFormat(value: string): InboxBodyFormat {
  if (INBOX_BODY_FORMATS.includes(value as InboxBodyFormat)) return value as InboxBodyFormat;
  throw new Error(`Body format must be one of ${INBOX_BODY_FORMATS.join(' / ')}`);
}

function parseInboxFolder(value: string): string {
  if (value === 'inbox' || value === 'quarantine') return value;
  throw new Error('folder must be inbox or quarantine');
}

function parsePositiveInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error('must be a positive integer');
  return parsed;
}

const INBOX_SEARCH_LABELS = {
  sender: 'Search by sender; with --match fuzzy it also matches the display name',
  query: 'Fuzzy search across recipient, sender, display name, and subject (not the body)',
  time: 'Received time',
};

function formatTimestamp(value?: number | null): string {
  return value ? new Date(value * 1000).toISOString() : '-';
}

function truncate(value: string | null | undefined, max = 48): string {
  if (!value) return '';
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function printMessage(message: InboxMessage) {
  info(`ID: ${message.id}`);
  info(`Thread: ${message.thread_id}`);
  info(`Direction: ${message.direction}`);
  info(`From: ${message.from_name ? `${message.from_name} <${message.from_address}>` : message.from_address}`);
  // Replies go to Reply-To rather than From by default; show it only when they differ so the reply target is clear.
  if (message.reply_to_address && message.reply_to_address !== message.from_address) {
    info(`Reply-To: ${message.reply_to_address}`);
  }
  info(`To: ${message.to_address}`);
  info(`Subject: ${message.subject || '(no subject)'}`);
  info(`Time: ${formatTimestamp(message.received_at)}`);
  info(`Read: ${message.is_read ? 'yes' : 'no'}`);
  if (message.folder) info(`Folder: ${message.folder}`);
  if (message.quarantine_reason) info(`Quarantine reason: ${message.quarantine_reason}`);
  if (message.authentication_json) info(`Authentication: ${message.authentication_json}`);
  if (message.text_body) info(`\n${message.text_body}`);
  else if (message.html_body) info(`\n${message.html_body}`);
}

async function readOptionalFile(inline: string | undefined, path: string | undefined, label: string) {
  if (inline && path) throw new Error(`${label} cannot be combined with its file option`);
  return path ? fs.readFile(path, 'utf8') : inline;
}

// --markdown is an alternative body: Mailly renders the HTML, so it never goes with --text/--html.
async function readMarkdown(opts: { markdown?: string; markdownFile?: string }, text?: string, html?: string) {
  const markdown = await readOptionalFile(opts.markdown, opts.markdownFile, '--markdown');
  if (markdown && (text || html)) throw new Error('--markdown cannot be combined with --text or --html');
  return markdown;
}

function readStateFromOptions(opts: { read?: boolean; unread?: boolean }): boolean {
  if (Boolean(opts.read) === Boolean(opts.unread)) {
    throw new Error('Specify exactly one of --read or --unread');
  }
  return Boolean(opts.read);
}

function activeFromOptions(opts: { enable?: boolean; disable?: boolean }): boolean | undefined {
  if (opts.enable && opts.disable) throw new Error('Use either --enable or --disable, not both');
  if (opts.enable) return true;
  if (opts.disable) return false;
  return undefined;
}

function printLastTest(config: Pick<InboxWebhookConfig, 'lastTest'>) {
  const last = config.lastTest;
  if (!last) return info('Last test: never');
  const detail = last.ok ? `HTTP ${last.responseStatus}` : (last.error ?? `HTTP ${last.responseStatus}`);
  info(`Last test: ${last.ok ? 'passed' : 'failed'} (${detail}) at ${last.at}`);
}

function printEndpoint(endpoint: InboxWebhookEndpoint) {
  info(`ID: ${endpoint.id}`);
  info(`Address: ${endpoint.address ?? endpoint.addressId}`);
  info(`URL: ${endpoint.url}`);
  info(`Status: ${endpoint.active ? 'active' : 'disabled'}`);
  info(`Body format: ${endpoint.bodyFormat}`);
  info(`Strip quotes: ${endpoint.stripQuotes ? 'on' : 'off'}`);
  printDeliverySettings(endpoint);
  printLastTest(endpoint);
}

function printSigningSecret(secret: string | undefined) {
  if (!secret) return;
  warn('The signing secret is shown only once. Save it now:');
  info(secret);
}

/** A failed test still returns HTTP 200 from Mailly; exit non-zero so scripts can tell. */
function reportTestResult(test: InboxWebhookTestResult, url: string) {
  if (!test.ok) process.exitCode = 1;
  if (getOutputFormat() === 'json') return;
  if (test.ok) success(`Test event delivered to ${url} (HTTP ${test.responseStatus}, ${test.durationMs} ms)`);
  else warn(`Test event failed for ${url}: ${test.error ?? `HTTP ${test.responseStatus}`} (${test.durationMs} ms)`);
  info(`Event ID: ${test.eventId}`);
  if (test.responseBody) info(`Response: ${test.responseBody}`);
}

async function clientFor(command: Command): Promise<MaillyClient> {
  let root: Command = command;
  while (root.parent) root = root.parent;
  const opts = root.opts() as { apiKey?: string; baseUrl?: string };
  return new MaillyClient(await resolveAuth({ apiKey: opts.apiKey, baseUrl: opts.baseUrl }));
}

export function registerInbox(program: Command) {
  const inbox = program.command('inbox').description('Manage inbox addresses, messages, and the inbound webhook');
  const addresses = inbox.command('addresses').description('Manage inbox addresses');

  addresses
    .command('list', { isDefault: true })
    .description('List inbox addresses and available domains for this account')
    .action(async (_opts, command) => {
      const res = await (await clientFor(command)).listInboxAddresses();
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.addresses.length) return info('No inbox addresses');
      printTable(['ID', 'Address', 'Messages', 'Created at'], res.addresses.map((address) => [
        address.id,
        address.address,
        String(address.message_count),
        formatTimestamp(address.created_at),
      ]));
    });

  addresses
    .command('create')
    .description('Create an address on a domain with MX inbound enabled')
    .requiredOption('--domain <domain>', 'Domain that has passed ownership and MX verification')
    .option('--prefix <prefix>', 'Address prefix; the server generates a random one if omitted')
    .action(async (opts: { domain: string; prefix?: string }, command) => {
      const res = await (await clientFor(command)).createInboxAddress({
        domain: opts.domain.trim().toLowerCase(),
        ...(opts.prefix?.trim() ? { prefix: opts.prefix.trim().toLowerCase() } : {}),
      });
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.address) throw new Error(res.error || 'Failed to create inbox address');
      success(`Inbox address ${res.address.address} created`);
    });

  addresses
    .command('delete')
    .description('Delete an inbox address with all its messages and attachments')
    .argument('<address-id>', 'Inbox address ID')
    .requiredOption('--yes', 'Confirm permanently deleting the address with all its messages and attachments')
    .action(async (addressId: string, _opts: { yes: boolean }, command: Command) => {
      const res = await (await clientFor(command)).deleteInboxAddress(addressId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Inbox address ${addressId} and its messages deleted`);
    });

  const blocked = inbox.command('blocked').description('Block senders: their mail goes straight to quarantine');

  blocked
    .command('list', { isDefault: true })
    .description('List blocked addresses and domains')
    .action(async (_opts, command) => {
      const res = await (await clientFor(command)).listBlockedSenders();
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.blocked_senders.length) return info('No blocked senders');
      printTable(['Sender', 'Kind', 'Blocked at'], res.blocked_senders.map((row) => [
        row.sender,
        row.kind,
        formatTimestamp(row.created_at),
      ]));
    });

  blocked
    .command('add')
    .description('Block an address or a whole domain; new mail from it is quarantined and inbox mail from it moves to quarantine. Webhooks, agents and forwarding never see it')
    .argument('<sender>', 'Email address (name@example.com) or domain (example.com, exact domain only)')
    .requiredOption('--yes', 'Confirm blocking this sender')
    .action(async (sender: string, _opts, command: Command) => {
      const res = await (await clientFor(command)).blockSender(sender);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Blocked ${res.blocked_sender.sender}; moved ${res.moved_count} message(s) to quarantine`);
    });

  blocked
    .command('remove')
    .description('Unblock an address or domain; mail already quarantined stays there (use inbox messages release)')
    .argument('<sender>', 'The blocked address or domain, as blocked list shows it')
    .requiredOption('--yes', 'Confirm unblocking this sender')
    .action(async (sender: string, _opts, command: Command) => {
      const client = await clientFor(command);
      const wanted = sender.trim().toLowerCase().replace(/^@/, '');
      const row = (await client.listBlockedSenders()).blocked_senders.find((item) => item.sender === wanted);
      if (!row) throw new Error(`${wanted} is not blocked`);
      const res = await client.unblockSender(row.id);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Unblocked ${wanted}`);
    });

  const messages = inbox.command('messages').description('Read inbound messages');

  addMailSearchOptions(messages
    .command('list', { isDefault: true })
    .description('List or search message summaries page by page; reading does not change read state')
    .option('--address-id <id>', 'Only show this inbox address')
    .option('--limit <n>', 'Number of results', parsePositiveInteger)
    .option('--cursor <cursor>', 'Next-page cursor returned by the server')
    .option('--folder <folder>', 'inbox / quarantine (default inbox)', parseInboxFolder)
    .option('--sender-domain <domain>', 'Filter by sender domain (case-insensitive exact domain match, subdomains excluded; indexed)'), INBOX_SEARCH_LABELS)
    .action(async (opts: InboxListOptions, command) => {
      const res = await (await clientFor(command)).listInboxMessages(opts);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.messages.length) return info('No messages');
      printTable(['Time', 'Status', 'Direction', 'From', 'To', 'Subject', 'ID'], res.messages.map((message) => [
        formatTimestamp(message.received_at),
        message.direction === 'outbound' ? '-' : (message.is_read ? 'read' : 'unread'),
        message.direction,
        truncate(message.from_address, 30),
        truncate(message.to_address, 30),
        truncate(message.subject),
        message.id,
      ]));
      if (res.cursor) info(`Next page cursor: ${res.cursor}`);
    });

  messages
    .command('show')
    .description('Show one message; reading does not change read state')
    .argument('<message-id>', 'Message ID')
    .action(async (messageId: string, _opts, command) => {
      const res = await (await clientFor(command)).getInboxMessage(messageId);
      if (getOutputFormat() === 'json') return printJSON(res);
      printMessage(res.message);
    });

  messages
    .command('release')
    .description('Restore a quarantined message to the inbox; does not replay webhooks or trigger agents')
    .argument('<message-id>', 'Message ID')
    .requiredOption('--yes', 'Confirm you reviewed the message and want it restored to the inbox')
    .action(async (messageId: string, _opts, command) => {
      const res = await (await clientFor(command)).releaseInboxMessage(messageId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Message ${messageId} restored to the inbox`);
    });

  messages
    .command('content')
    .description('Read the body of one message without side effects')
    .argument('<message-id>', 'Message ID')
    .option(
      '--format <format>',
      'Body format: text / markdown / html (default text)',
      parseInboxBodyFormat,
      'text',
    )
    .option('--strip-quotes', 'Strip quoted reply history added by mail clients')
    .action(async (
      messageId: string,
      opts: { format: InboxBodyFormat; stripQuotes?: boolean },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).getInboxMessageContent(messageId, {
        format: opts.format,
        stripQuotes: opts.stripQuotes,
      });
      if (getOutputFormat() === 'json') return printJSON(res);
      const content = res.content[opts.format];
      if (content == null) return info(`This message has no ${opts.format} body`);
      info(content);
      if (opts.stripQuotes && res.content.quotes_stripped === false) {
        warn('Could not reliably detect quoted history; returning the full body');
      }
    });

  messages
    .command('read-state')
    .description('Set the read state of one inbound message')
    .argument('<message-id>', 'Message ID')
    .option('--read', 'Mark as read')
    .option('--unread', 'Mark as unread')
    .action(async (
      messageId: string,
      opts: { read?: boolean; unread?: boolean },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).setInboxMessageReadState(
        messageId,
        readStateFromOptions(opts),
      );
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Message ${messageId} marked as ${res.is_read ? 'read' : 'unread'}`);
    });

  messages
    .command('reply')
    .description('Reply from the original inbox address (counts toward email usage)')
    .argument('<message-id>', 'ID of the message to reply to')
    .requiredOption('--idempotency-key <key>', 'Stable idempotency key for the reply (8-200 characters)')
    .option('--text <text>', 'Plain-text reply body')
    .option('--text-file <path>', 'Read the plain-text reply body from a file')
    .option('--html <html>', 'HTML reply body')
    .option('--html-file <path>', 'Read the HTML reply body from a file')
    .option('--markdown <markdown>', 'Markdown reply body, rendered to HTML by Mailly; not with --text/--html')
    .option('--markdown-file <path>', 'Read the Markdown reply body from a file')
    .option('--to <email>', 'Override the reply recipient')
    .option('--all', 'Reply all: also Cc the original To/Cc recipients, excluding your own address')
    .option('--cc <email>', 'Cc address (repeatable or comma-separated; each is billed as a recipient)', collectAddresses, [] as string[])
    .option('--bcc <email>', 'Bcc address, hidden from other recipients (repeatable or comma-separated)', collectAddresses, [] as string[])
    .option('--subject <subject>', 'Override the generated Re: subject')
    .option('--from-name <name>', 'Sender display name')
    .option('--attachment <path>', 'Attach a local file (repeatable; up to 10 files / 6MB total)', (v, p: string[]) => [...p, v], [] as string[])
    .option('--inline <content-id=path>', 'Add an inline image referenced by HTML cid: (repeatable)', (v, p: string[]) => [...p, v], [] as string[])
    .action(async (
      messageId: string,
      opts: {
        idempotencyKey: string;
        text?: string;
        textFile?: string;
        html?: string;
        htmlFile?: string;
        markdown?: string;
        markdownFile?: string;
        to?: string;
        all?: boolean;
        cc: string[];
        bcc: string[];
        subject?: string;
        fromName?: string;
        attachment?: string[];
        inline?: string[];
      },
      command: Command,
    ) => {
      if (!/^[A-Za-z0-9._:-]{8,200}$/.test(opts.idempotencyKey)) {
        throw new Error('--idempotency-key must be 8-200 letters, digits, or . _ : -');
      }
      const text = await readOptionalFile(opts.text, opts.textFile, '--text');
      const html = await readOptionalFile(opts.html, opts.htmlFile, '--html');
      const markdown = await readMarkdown(opts, text, html);
      if (!text && !html && !markdown) throw new Error('A reply needs --markdown, --text or --html (or their -file forms)');
      if (opts.inline?.length && !html) throw new Error('--inline requires an HTML body');
      const attachments = await loadEmailAttachments(opts.attachment, opts.inline);
      const res = await (await clientFor(command)).replyToInboxMessage(messageId, {
        ...(markdown ? { markdown } : {}),
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
        ...(opts.to ? { to: opts.to.trim() } : {}),
        ...(opts.all ? { reply_all: true } : {}),
        ...(opts.cc.length ? { cc: opts.cc } : {}),
        ...(opts.bcc.length ? { bcc: opts.bcc } : {}),
        ...(opts.subject ? { subject: opts.subject } : {}),
        ...(opts.fromName ? { fromName: opts.fromName } : {}),
        ...(attachments.length ? { attachments } : {}),
      }, opts.idempotencyKey);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (res.status === 'processing') {
        info(`Reply still processing; request ID: ${res.request_id}`);
        return;
      }
      success(`Reply sent${res.to ? ` to ${res.to}` : ''}`);
      if (res.cc?.length) info(`Cc: ${res.cc.join(', ')}`);
      if (res.bcc?.length) info(`Bcc: ${res.bcc.join(', ')}`);
      if (res.request_id) info(`Request ID: ${res.request_id}`);
      if (res.thread_id) info(`Thread ID: ${res.thread_id}`);
    });

  messages
    .command('forward')
    .description('Forward a message from the original inbox address (counts toward email usage); original attachments are included by default')
    .argument('<message-id>', 'ID of the message to forward')
    .requiredOption('--to <email>', 'Forward to this address')
    .option('--cc <email>', 'Cc address (repeatable or comma-separated; each is billed as a recipient)', collectAddresses, [] as string[])
    .option('--bcc <email>', 'Bcc address, hidden from other recipients (repeatable or comma-separated)', collectAddresses, [] as string[])
    .requiredOption('--idempotency-key <key>', 'Stable idempotency key for the forward (8-200 characters)')
    .option('--text <text>', 'Plain-text note (placed above the forwarded content)')
    .option('--text-file <path>', 'Read the plain-text note from a file')
    .option('--html <html>', 'HTML note')
    .option('--html-file <path>', 'Read the HTML note from a file')
    .option('--markdown <markdown>', 'Markdown note, rendered to HTML by Mailly; not with --text/--html')
    .option('--markdown-file <path>', 'Read the Markdown note from a file')
    .option('--subject <subject>', 'Override the generated Fwd: subject')
    .option('--from-name <name>', 'Sender display name')
    .option('--no-attachments', 'Do not forward the original attachments')
    .option('--attachment <path>', 'Attach an extra local file (repeatable; up to 10 files / 6MB total)', (v, p: string[]) => [...p, v], [] as string[])
    .action(async (
      messageId: string,
      opts: {
        to: string;
        cc: string[];
        bcc: string[];
        idempotencyKey: string;
        text?: string;
        textFile?: string;
        html?: string;
        htmlFile?: string;
        markdown?: string;
        markdownFile?: string;
        subject?: string;
        fromName?: string;
        attachments: boolean;
        attachment?: string[];
      },
      command: Command,
    ) => {
      if (!/^[A-Za-z0-9._:-]{8,200}$/.test(opts.idempotencyKey)) {
        throw new Error('--idempotency-key must be 8-200 letters, digits, or . _ : -');
      }
      const text = await readOptionalFile(opts.text, opts.textFile, '--text');
      const html = await readOptionalFile(opts.html, opts.htmlFile, '--html');
      const markdown = await readMarkdown(opts, text, html);
      const attachments = await loadEmailAttachments(opts.attachment, []);
      const res = await (await clientFor(command)).forwardInboxMessage(messageId, {
        to: opts.to.trim(),
        ...(opts.cc.length ? { cc: opts.cc } : {}),
        ...(opts.bcc.length ? { bcc: opts.bcc } : {}),
        ...(text ? { text } : {}),
        ...(html ? { html } : {}),
        ...(markdown ? { markdown } : {}),
        ...(opts.subject ? { subject: opts.subject } : {}),
        ...(opts.fromName ? { fromName: opts.fromName } : {}),
        ...(opts.attachments === false ? { includeAttachments: false } : {}),
        ...(attachments.length ? { attachments } : {}),
      }, opts.idempotencyKey);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (res.status === 'processing') {
        info(`Forward still processing; request ID: ${res.request_id}`);
        return;
      }
      success(`Forwarded to ${res.to ?? opts.to}`);
      if (res.cc?.length) info(`Cc: ${res.cc.join(', ')}`);
      if (res.bcc?.length) info(`Bcc: ${res.bcc.join(', ')}`);
      if (res.request_id) info(`Request ID: ${res.request_id}`);
      if (res.thread_id) info(`Thread ID: ${res.thread_id}`);
    });

  messages
    .command('delete')
    .description('Permanently delete one message with its stored body and attachments')
    .argument('<message-id>', 'Message ID')
    .requiredOption('--yes', 'Confirm permanent deletion')
    .action(async (messageId: string, _opts: { yes: boolean }, command: Command) => {
      const res = await (await clientFor(command)).deleteInboxMessage(messageId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Message ${messageId} deleted`);
    });

  addWaitCommand(inbox);

  const threads = inbox.command('threads').description('Browse the inbox by thread');

  addMailSearchOptions(threads
    .command('list', { isDefault: true })
    .description('List or search thread summaries page by page (a thread matches if any of its messages does); reading does not change read state')
    .option('--address-id <id>', 'Only show this inbox address')
    .option('--limit <n>', 'Number of results', parsePositiveInteger)
    .option('--cursor <cursor>', 'Next-page cursor returned by the server')
    .option('--folder <folder>', 'inbox / quarantine (default inbox)', parseInboxFolder)
    .option('--unread', 'Only threads with unread mail')
    .option('--sender-domain <domain>', 'Filter by sender domain (case-insensitive exact domain match, subdomains excluded; indexed)'), INBOX_SEARCH_LABELS)
    .action(async (opts: InboxListOptions & { unread?: boolean }, command) => {
      const res = await (await clientFor(command)).listInboxThreads(opts);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.threads.length) return info('No threads');
      printTable(['Time', 'Unread', 'Messages', 'Subject', 'Thread ID'], res.threads.map((thread) => [
        formatTimestamp(thread.last_received_at),
        String(thread.unread_count),
        String(thread.message_count),
        truncate(thread.latest_message?.subject),
        thread.thread_id,
      ]));
      if (typeof res.unread_threads === 'number') info(`Threads with unread mail: ${res.unread_threads}`);
      if (res.cursor) info(`Next page cursor: ${res.cursor}`);
    });

  threads
    .command('show')
    .description('Show every message in a thread; reading does not change read state')
    .argument('<thread-id>', 'Thread ID')
    .option('--folder <folder>', 'inbox / quarantine (default inbox)', parseInboxFolder)
    .action(async (threadId: string, opts: { folder?: string }, command) => {
      const res = await (await clientFor(command)).getInboxThread(threadId, opts.folder);
      if (getOutputFormat() === 'json') return printJSON(res);
      for (const [index, message] of res.messages.entries()) {
        if (index > 0) info('\n---\n');
        printMessage(message);
      }
    });

  threads
    .command('read-state')
    .description('Set the read state of every inbound message in a thread')
    .argument('<thread-id>', 'Thread ID')
    .option('--read', 'Mark as read')
    .option('--unread', 'Mark as unread')
    .action(async (
      threadId: string,
      opts: { read?: boolean; unread?: boolean },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).setInboxThreadReadState(
        threadId,
        readStateFromOptions(opts),
      );
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Thread ${threadId} marked as ${res.is_read ? 'read' : 'unread'} (${res.updated_count} messages updated)`);
    });

  const replies = inbox.command('replies').description('Look up idempotent reply requests');

  replies
    .command('show')
    .argument('<request-id>', 'Reply request ID')
    .action(async (requestId: string, _opts, command) => {
      const res = await (await clientFor(command)).getInboxReply(requestId);
      if (getOutputFormat() === 'json') return printJSON(res);
      info(`Status: ${res.request.status}`);
      info(`Reply message ID: ${res.request.reply_email_id}`);
      if (res.request.response_status != null) info(`Response status: ${res.request.response_status}`);
    });

  const attachments = inbox.command('attachments').description('Download private inbound attachments');

  attachments
    .command('download')
    .argument('<message-id>', 'Message ID')
    .argument('<attachment-id>', 'Attachment ID')
    .argument('[output]', 'Output file path (defaults to the original file name)')
    .option('--force', 'Overwrite an existing output file')
    .action(async (
      messageId: string,
      attachmentId: string,
      output: string | undefined,
      opts: { force?: boolean },
      command: Command,
    ) => {
      const result = await (await clientFor(command)).downloadInboxAttachment(messageId, attachmentId);
      const target = resolvePath(output || basename(result.filename));
      try {
        await fs.writeFile(target, result.bytes, { flag: opts.force ? 'w' : 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(`Output file already exists: ${target} (add --force to overwrite)`);
        }
        throw error;
      }
      if (getOutputFormat() === 'json') {
        return printJSON({
          success: true,
          path: target,
          bytes: result.bytes.byteLength,
          contentType: result.contentType,
        });
      }
      success(`Attachment saved to ${target}`);
    });

  const webhook = inbox.command('webhook').description('Configure the signed inbound webhook');

  webhook
    .command('get', { isDefault: true })
    .alias('show')
    .description('Show the current inbound webhook configuration')
    .action(async (_opts, command) => {
      const res = await (await clientFor(command)).getInboxWebhook();
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.webhook) return info('No inbound webhook configured');
      info(`URL: ${res.webhook.url}`);
      info(`Status: ${res.webhook.active ? 'active' : 'disabled'}`);
      info(`Body format: ${res.webhook.bodyFormat}`);
      info(`Strip quotes: ${res.webhook.stripQuotes ? 'on' : 'off'}`);
      info(`Events: ${res.webhook.events.join(', ')}`);
      printDeliverySettings(res.webhook);
      printLastTest(res.webhook);
    });

  addDeliveryOptions(webhook
    .command('set')
    .description('Create or update the inbound webhook; omitted delivery settings keep their values')
    .requiredOption('--url <url>', 'Public HTTPS callback URL')
    .option('--body-format <format>', 'Pushed body format: text / markdown / html', parseInboxBodyFormat)
    .option('--strip-quotes', 'Strip quoted reply history added by mail clients when pushing')
    .option('--no-strip-quotes', 'Keep the full quoted history when pushing')
    .option('--signing-secret <secret>', 'Custom signing secret (whsec_ + base64 of 24-64 random bytes)')
    .option('--rotate-secret', 'Generate a new signing secret'), { toFilter: true })
    .action(async (
      opts: DeliveryOptions & {
        url: string;
        bodyFormat?: InboxBodyFormat;
        stripQuotes?: boolean;
        signingSecret?: string;
        rotateSecret?: boolean;
      },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).setInboxWebhook({
        ...(await deliveryInputFrom(opts)),
        url: opts.url.trim(),
        ...(opts.bodyFormat ? { bodyFormat: opts.bodyFormat } : {}),
        ...(typeof opts.stripQuotes === 'boolean' ? { stripQuotes: opts.stripQuotes } : {}),
        ...(opts.signingSecret ? { signingSecret: opts.signingSecret } : {}),
        ...(opts.rotateSecret ? { rotateSecret: true } : {}),
      });
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Inbound webhook configured: ${res.webhook.url}`);
      info(`Body format: ${res.webhook.bodyFormat}`);
      info(`Strip quotes: ${res.webhook.stripQuotes ? 'on' : 'off'}`);
      printDeliverySettings(res.webhook);
      if (res.signingSecret) {
        warn('The signing secret is shown only once. Save it now:');
        info(res.signingSecret);
      }
    });

  webhook
    .command('delete')
    .alias('disable')
    .description('Disable the inbound webhook (keeps its configuration and delivery history)')
    .action(async (_opts, command) => {
      const res = await (await clientFor(command)).disableInboxWebhook();
      if (getOutputFormat() === 'json') return printJSON(res);
      success(res.disabled ? 'Inbound webhook disabled' : 'No inbound webhook to disable');
    });

  webhook
    .command('test')
    .description('Send a sample email to the default inbound webhook now, exactly like a real delivery (template, headers, signature), and show the response (exits 1 if it does not return 2xx)')
    .action(async (_opts, command) => {
      const res = await (await clientFor(command)).testInboxWebhook();
      if (getOutputFormat() === 'json') printJSON(res);
      reportTestResult(res.test, 'the default webhook');
    });

  registerDeliveryLog(webhook, clientFor);

  const endpoints = webhook
    .command('endpoints')
    .alias('endpoint')
    .description('Manage per-address webhook endpoints (up to 10 per address; each active endpoint gets its own delivery)');

  endpoints
    .command('list', { isDefault: true })
    .alias('ls')
    .description('List per-address webhook endpoints')
    .option('--address-id <id>', 'Only endpoints of this inbox address')
    .action(async (opts: { addressId?: string }, command: Command) => {
      const res = await (await clientFor(command)).listInboxWebhookEndpoints(opts.addressId);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.endpoints.length) {
        return info(opts.addressId
          ? 'This address has no endpoints and uses the default webhook'
          : 'No per-address webhook endpoints; all addresses use the default webhook');
      }
      printTable(
        ['ID', 'Address', 'URL', 'Status', 'Format', 'Last test'],
        res.endpoints.map((endpoint) => [
          endpoint.id,
          endpoint.address ?? endpoint.addressId,
          truncate(endpoint.url, 56),
          endpoint.active ? 'active' : 'disabled',
          endpoint.bodyFormat,
          endpoint.lastTest ? `${endpoint.lastTest.ok ? 'passed' : 'failed'} ${endpoint.lastTest.at}` : '-',
        ]),
      );
    });

  endpoints
    .command('get')
    .alias('show')
    .description('Show a webhook endpoint')
    .argument('<endpoint-id>', 'Endpoint ID (whk_...)')
    .action(async (endpointId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).getInboxWebhookEndpoint(endpointId);
      if (getOutputFormat() === 'json') return printJSON(res);
      printEndpoint(res.endpoint);
    });

  addDeliveryOptions(endpoints
    .command('add')
    .alias('create')
    .description('Add a webhook endpoint to an inbox address (while it has an active endpoint, that address no longer uses the default webhook)')
    .requiredOption('--address-id <id>', 'Inbox address ID (see mailly inbox addresses list)')
    .requiredOption('--url <url>', 'Public HTTPS callback URL, unique per address')
    .option('--body-format <format>', 'Pushed body format: text / markdown / html (default text)', parseInboxBodyFormat)
    .option('--strip-quotes', 'Strip quoted reply history added by mail clients when pushing')
    .option('--signing-secret <secret>', 'Custom signing secret (whsec_ + base64 of 24-64 random bytes); generated when omitted')
    .option('--disable', 'Create the endpoint disabled'), { toFilter: false })
    .action(async (
      opts: DeliveryOptions & {
        addressId: string;
        url: string;
        bodyFormat?: InboxBodyFormat;
        stripQuotes?: boolean;
        signingSecret?: string;
        disable?: boolean;
      },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).createInboxWebhookEndpoint({
        ...(await deliveryInputFrom(opts)),
        addressId: opts.addressId,
        url: opts.url.trim(),
        ...(opts.bodyFormat ? { bodyFormat: opts.bodyFormat } : {}),
        ...(opts.stripQuotes ? { stripQuotes: true } : {}),
        ...(opts.signingSecret ? { signingSecret: opts.signingSecret } : {}),
        ...(opts.disable ? { active: false } : {}),
      });
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Webhook endpoint ${res.endpoint.id} added for ${res.endpoint.address ?? res.endpoint.addressId}`);
      printEndpoint(res.endpoint);
      printSigningSecret(res.signingSecret);
      info(`Verify it with: mailly inbox webhook endpoints test ${res.endpoint.id}`);
    });

  addDeliveryOptions(endpoints
    .command('update')
    .alias('set')
    .description('Update a webhook endpoint; omitted options keep their current values')
    .argument('<endpoint-id>', 'Endpoint ID (whk_...)')
    .option('--url <url>', 'Public HTTPS callback URL, unique per address')
    .option('--body-format <format>', 'Pushed body format: text / markdown / html', parseInboxBodyFormat)
    .option('--strip-quotes', 'Strip quoted reply history added by mail clients when pushing')
    .option('--no-strip-quotes', 'Keep the full quoted history when pushing')
    .option('--enable', 'Enable the endpoint')
    .option('--disable', 'Disable the endpoint (the address falls back to the default webhook when none is active)')
    .option('--signing-secret <secret>', 'Custom signing secret (whsec_ + base64 of 24-64 random bytes)')
    .option('--rotate-secret', 'Generate a new signing secret'), { toFilter: false })
    .action(async (
      endpointId: string,
      opts: DeliveryOptions & {
        url?: string;
        bodyFormat?: InboxBodyFormat;
        stripQuotes?: boolean;
        enable?: boolean;
        disable?: boolean;
        signingSecret?: string;
        rotateSecret?: boolean;
      },
      command: Command,
    ) => {
      const active = activeFromOptions(opts);
      const input = {
        ...(await deliveryInputFrom(opts)),
        ...(opts.url ? { url: opts.url.trim() } : {}),
        ...(opts.bodyFormat ? { bodyFormat: opts.bodyFormat } : {}),
        ...(typeof opts.stripQuotes === 'boolean' ? { stripQuotes: opts.stripQuotes } : {}),
        ...(typeof active === 'boolean' ? { active } : {}),
        ...(opts.signingSecret ? { signingSecret: opts.signingSecret } : {}),
        ...(opts.rotateSecret ? { rotateSecret: true } : {}),
      };
      if (!Object.keys(input).length) throw new Error('Nothing to update; pass at least one option');
      const res = await (await clientFor(command)).updateInboxWebhookEndpoint(endpointId, input);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Webhook endpoint ${res.endpoint.id} updated`);
      printEndpoint(res.endpoint);
      printSigningSecret(res.signingSecret);
    });

  endpoints
    .command('delete')
    .alias('remove')
    .description('Delete a webhook endpoint (already queued deliveries still finish)')
    .argument('<endpoint-id>', 'Endpoint ID (whk_...)')
    .action(async (endpointId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).deleteInboxWebhookEndpoint(endpointId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Webhook endpoint ${endpointId} deleted`);
    });

  endpoints
    .command('test')
    .description('Send a sample email to an endpoint now, even if disabled, exactly like a real delivery, and show the response (exits 1 if it does not return 2xx)')
    .argument('<endpoint-id>', 'Endpoint ID (whk_...)')
    .action(async (endpointId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).testInboxWebhookEndpoint(endpointId);
      if (getOutputFormat() === 'json') printJSON(res);
      reportTestResult(res.test, res.endpoint.url);
    });

  const addressWebhook = webhook
    .command('address')
    .description('Single-endpoint shortcut for an inbox address; acts on its oldest endpoint (use "endpoints" to manage several)');

  addressWebhook
    .command('get')
    .description('Show the oldest webhook endpoint of an inbox address')
    .argument('<address-id>', 'Inbox address ID (see mailly inbox addresses list)')
    .action(async (addressId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).getInboxWebhookAddressSubscription(addressId);
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.subscription) return info('This address has no dedicated webhook and uses the global webhook');
      info(`Address: ${res.subscription.addressId}`);
      info(`URL: ${res.subscription.url}`);
      info(`Status: ${res.subscription.active ? 'active' : 'disabled'}`);
      info(`Body format: ${res.subscription.bodyFormat}`);
      info(`Strip quotes: ${res.subscription.stripQuotes ? 'on' : 'off'}`);
      if ((res.subscription.endpointCount ?? 1) > 1) {
        info(`This address has ${res.subscription.endpointCount} endpoints; see mailly inbox webhook endpoints list --address-id ${addressId}`);
      }
    });

  addressWebhook
    .command('set')
    .description('Create the first webhook endpoint of an inbox address, or update its oldest one')
    .argument('<address-id>', 'Inbox address ID (see mailly inbox addresses list)')
    .requiredOption('--url <url>', 'Public HTTPS callback URL')
    .option('--body-format <format>', 'Pushed body format: text / markdown / html', parseInboxBodyFormat)
    .option('--strip-quotes', 'Strip quoted reply history added by mail clients when pushing')
    .option('--no-strip-quotes', 'Keep the full quoted history when pushing')
    .option('--signing-secret <secret>', 'Custom signing secret (whsec_ + base64 of 24-64 random bytes)')
    .option('--rotate-secret', 'Generate a new signing secret')
    .action(async (
      addressId: string,
      opts: {
        url: string;
        bodyFormat?: InboxBodyFormat;
        stripQuotes?: boolean;
        signingSecret?: string;
        rotateSecret?: boolean;
      },
      command: Command,
    ) => {
      const res = await (await clientFor(command)).setInboxWebhookAddressSubscription(addressId, {
        url: opts.url.trim(),
        ...(opts.bodyFormat ? { bodyFormat: opts.bodyFormat } : {}),
        ...(typeof opts.stripQuotes === 'boolean' ? { stripQuotes: opts.stripQuotes } : {}),
        ...(opts.signingSecret ? { signingSecret: opts.signingSecret } : {}),
        ...(opts.rotateSecret ? { rotateSecret: true } : {}),
      });
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Dedicated webhook for address ${res.subscription.addressId} configured: ${res.subscription.url}`);
      info(`Body format: ${res.subscription.bodyFormat}`);
      info(`Strip quotes: ${res.subscription.stripQuotes ? 'on' : 'off'}`);
      if (res.signingSecret) {
        warn('The signing secret is shown only once. Save it now:');
        info(res.signingSecret);
      }
    });

  addressWebhook
    .command('delete')
    .alias('remove')
    .description('Delete the oldest webhook endpoint of an inbox address')
    .argument('<address-id>', 'Inbox address ID')
    .action(async (addressId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).removeInboxWebhookAddressSubscription(addressId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(res.removed
        ? 'Oldest webhook endpoint deleted; with no active endpoint left, the address uses the default webhook'
        : 'This address has no dedicated webhook');
    });
}
