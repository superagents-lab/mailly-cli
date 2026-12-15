import type { Command } from 'commander';
import { resolveAuth } from '../config.js';
import { MaillyClient, type ForwardingRule, type ForwardingRuleInput, type InboxWebhookFilters } from '../client.js';
import { getOutputFormat, info, printJSON, printTable, success, warn } from '../output.js';

const DELIVERY_STATUSES = ['queued', 'sending', 'sent', 'skipped', 'failed'];

async function clientFor(command: Command): Promise<MaillyClient> {
  let root: Command = command;
  while (root.parent) root = root.parent;
  const opts = root.opts() as { apiKey?: string; baseUrl?: string };
  return new MaillyClient(await resolveAuth({ apiKey: opts.apiKey, baseUrl: opts.baseUrl }));
}

function collect(value: string, previous: string[]) {
  return [...previous, ...value.split(',').map((part) => part.trim()).filter(Boolean)];
}

function parseLimit(value: string) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) throw new Error('must be a whole number from 1 to 100');
  return parsed;
}

const time = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000).toISOString().replace('.000Z', 'Z') : '-');

interface RuleOptions {
  addressId?: string;
  all?: boolean;
  name?: string;
  to: string[];
  filterTo: string[];
  fromInclude: string[];
  fromExclude: string[];
  subjectInclude: string[];
  subjectExclude: string[];
  clearFilters?: boolean;
  includeLists?: boolean;
  enable?: boolean;
  disable?: boolean;
}

function addRuleOptions(command: Command) {
  return command
    .option('--address-id <id>', 'Only mail on this inbox address (default: every address)')
    .option('--name <name>', 'Label for the rule')
    .option('--to <email>', 'Destination address (repeatable or comma-separated, up to 5); new ones get a confirmation email', collect, [] as string[])
    .option('--filter-to <address>', 'Workspace-wide rules only: only mail sent to this inbox address (repeatable)', collect, [] as string[])
    .option('--from-include <address-or-domain>', 'Only senders matching this (repeatable)', collect, [] as string[])
    .option('--from-exclude <address-or-domain>', 'Skip senders matching this (repeatable)', collect, [] as string[])
    .option('--subject-include <keyword>', 'Only subjects containing this keyword (repeatable)', collect, [] as string[])
    .option('--subject-exclude <keyword>', 'Skip subjects containing this keyword (repeatable)', collect, [] as string[])
    .option('--clear-filters', 'Remove all filters')
    .option('--include-lists', 'Also forward newsletters and bulk mail')
    .option('--no-include-lists', 'Skip newsletters and bulk mail (default)');
}

function ruleInputFrom(opts: RuleOptions): ForwardingRuleInput {
  const input: ForwardingRuleInput = {};
  if (opts.addressId && opts.all) throw new Error('Use either --address-id or --all');
  if (opts.addressId) input.address_id = opts.addressId;
  if (opts.all) input.address_id = null;
  if (opts.name !== undefined) input.name = opts.name || null;
  if (opts.to.length) input.to = opts.to;
  const filters: InboxWebhookFilters = {};
  if (opts.filterTo.length) filters.toAddresses = opts.filterTo;
  if (opts.fromInclude.length) filters.fromInclude = opts.fromInclude;
  if (opts.fromExclude.length) filters.fromExclude = opts.fromExclude;
  if (opts.subjectInclude.length) filters.subjectInclude = opts.subjectInclude;
  if (opts.subjectExclude.length) filters.subjectExclude = opts.subjectExclude;
  if (opts.clearFilters) {
    if (Object.keys(filters).length) throw new Error('Use either --clear-filters or filter options');
    input.filters = null;
  } else if (Object.keys(filters).length) {
    input.filters = filters;
  }
  if (typeof opts.includeLists === 'boolean') input.include_lists = opts.includeLists;
  if (opts.enable && opts.disable) throw new Error('Use either --enable or --disable');
  if (opts.enable) input.enabled = true;
  if (opts.disable) input.enabled = false;
  return input;
}

function describeFilters(filters: InboxWebhookFilters, includeLists: boolean) {
  const parts = [
    filters.toAddresses?.length ? `to ${filters.toAddresses.join(', ')}` : '',
    filters.fromInclude?.length ? `from ${filters.fromInclude.join(', ')}` : '',
    filters.fromExclude?.length ? `not from ${filters.fromExclude.join(', ')}` : '',
    filters.subjectInclude?.length ? `subject has ${filters.subjectInclude.join(' / ')}` : '',
    filters.subjectExclude?.length ? `subject lacks ${filters.subjectExclude.join(' / ')}` : '',
    includeLists ? 'includes lists' : '',
  ].filter(Boolean);
  return parts.length ? parts.join('; ') : 'all new mail';
}

function printRule(rule: ForwardingRule) {
  info(`Rule: ${rule.id}${rule.name ? ` (${rule.name})` : ''}`);
  info(`Address: ${rule.address ?? 'every inbox address'}`);
  info(`Forward to: ${rule.to.map((to) => `${to.address} (${to.status})`).join(', ')}`);
  info(`Filters: ${describeFilters(rule.filters, rule.include_lists)}`);
  info(`Status: ${rule.enabled ? 'enabled' : 'paused'}`);
  const pending = rule.to.filter((to) => to.status !== 'verified');
  if (pending.length) warn(`Not forwarding to ${pending.map((to) => to.address).join(', ')} until confirmed from the email Mailly sent`);
}

export function registerForwarding(program: Command) {
  const forwarding = program
    .command('forwarding')
    .alias('forward-rules')
    .description('Auto-forward incoming mail to other mailboxes (destinations confirm by email first)');

  forwarding
    .command('list', { isDefault: true })
    .alias('ls')
    .description('List forwarding rules and destinations')
    .action(async (_opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).getForwarding();
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.rules.length) info('No forwarding rules. Add one with: mailly forwarding add --to you@example.com');
      else {
        printTable(
          ['ID', 'Address', 'Forward to', 'Filters', 'Status'],
          res.rules.map((rule) => [
            rule.id,
            rule.address ?? 'all',
            rule.to.map((to) => to.status === 'verified' ? to.address : `${to.address} (${to.status})`).join(', '),
            describeFilters(rule.filters, rule.include_lists),
            rule.enabled ? 'enabled' : 'paused',
          ]),
        );
      }
      if (res.destinations.length) {
        info('');
        printTable(
          ['Destination ID', 'Address', 'Status', 'Note'],
          res.destinations.map((destination) => [
            destination.id,
            destination.address,
            destination.status,
            destination.status === 'disabled' ? `turned off: ${destination.disabled_reason ?? 'unknown'}` : destination.status === 'pending' ? `confirmation sent ${time(destination.verification_sent_at)}` : '',
          ]),
        );
      }
    });

  addRuleOptions(forwarding
    .command('add')
    .alias('create')
    .description('Create a rule forwarding new mail on one inbox address (--address-id) or every address to 1-5 destinations'))
    .option('--disable', 'Create the rule paused')
    .action(async (opts: RuleOptions, command: Command) => {
      if (!opts.to.length) throw new Error('--to is required');
      const res = await (await clientFor(command)).createForwardingRule(ruleInputFrom(opts));
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Forwarding rule created: ${res.rule.id}`);
      printRule(res.rule);
    });

  addRuleOptions(forwarding
    .command('update')
    .alias('edit')
    .description('Update a rule; omitted options keep their values (--to replaces the destination list)')
    .argument('<rule-id>', 'Rule ID (frule_...)'))
    .option('--all', 'Apply the rule to every inbox address')
    .option('--enable', 'Resume the rule')
    .option('--disable', 'Pause the rule')
    .action(async (ruleId: string, opts: RuleOptions, command: Command) => {
      const input = ruleInputFrom(opts);
      if (!Object.keys(input).length) throw new Error('Nothing to update');
      const res = await (await clientFor(command)).updateForwardingRule(ruleId, input);
      if (getOutputFormat() === 'json') return printJSON(res);
      success('Forwarding rule updated');
      printRule(res.rule);
    });

  forwarding
    .command('remove')
    .alias('rm')
    .description('Delete a rule (mail already forwarded is not affected)')
    .argument('<rule-id>', 'Rule ID (frule_...)')
    .action(async (ruleId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).deleteForwardingRule(ruleId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success('Forwarding rule deleted');
    });

  const destinations = forwarding
    .command('destinations')
    .alias('destination')
    .description('Manage forwarding destinations');

  destinations
    .command('add')
    .description('Add a destination and send it a confirmation email (nothing is forwarded until the recipient confirms)')
    .argument('<email>', 'Destination address')
    .action(async (address: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).addForwardingDestination(address);
      if (getOutputFormat() === 'json') return printJSON(res);
      const destination = res.destination;
      if (destination.status === 'verified') success(`${destination.address} is ready to receive forwards (${destination.id})`);
      else info(`Confirmation email sent to ${destination.address} (${destination.id}). Forwarding starts once they click Confirm.`);
    });

  destinations
    .command('resend')
    .description('Send the confirmation email again (also turns a disabled destination back on once confirmed)')
    .argument('<destination-id>', 'Destination ID (fdst_...)')
    .action(async (destinationId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).resendForwardingVerification(destinationId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success(`Confirmation email sent to ${res.destination.address}`);
    });

  destinations
    .command('remove')
    .alias('rm')
    .description('Remove a destination from every rule; rules left with no destination are paused')
    .argument('<destination-id>', 'Destination ID (fdst_...)')
    .action(async (destinationId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).deleteForwardingDestination(destinationId);
      if (getOutputFormat() === 'json') return printJSON(res);
      success('Forwarding destination removed');
    });

  forwarding
    .command('deliveries')
    .alias('log')
    .description('List forwarding results, newest first: where each email was forwarded, or why not')
    .option('--email-id <id>', 'Only this incoming email')
    .option('--rule-id <id>', 'Only this rule')
    .option('--status <status>', `Only this status: ${DELIVERY_STATUSES.join(' / ')}`)
    .option('--failed', 'Shortcut for --status failed')
    .option('--limit <n>', 'Rows per page (1-100)', parseLimit)
    .option('--cursor <cursor>', 'next_cursor from the previous page')
    .action(async (
      opts: { emailId?: string; ruleId?: string; status?: string; failed?: boolean; limit?: number; cursor?: string },
      command: Command,
    ) => {
      const status = opts.failed ? 'failed' : opts.status;
      if (status && !DELIVERY_STATUSES.includes(status)) throw new Error(`--status must be one of ${DELIVERY_STATUSES.join(' / ')}`);
      const res = await (await clientFor(command)).listForwardingDeliveries({ ...opts, status });
      if (getOutputFormat() === 'json') return printJSON(res);
      if (!res.deliveries.length) return info('No forwarding results');
      printTable(
        ['ID', 'Status', 'Destination', 'Reason', 'Tries', 'Email', 'Created'],
        res.deliveries.map((delivery) => [
          delivery.id,
          delivery.status,
          delivery.destination,
          delivery.skip_reason ?? (delivery.status === 'failed' ? delivery.error ?? '' : ''),
          String(delivery.attempts),
          delivery.email_id,
          time(delivery.created_at),
        ]),
      );
      if (res.next_cursor) info(`More: --cursor ${res.next_cursor}`);
    });

  forwarding
    .command('retry')
    .description('Forward a failed or skipped delivery again now (sends a real email and counts as one sent email)')
    .argument('<delivery-id>', 'Delivery ID from mailly forwarding deliveries')
    .action(async (deliveryId: string, _opts: unknown, command: Command) => {
      const res = await (await clientFor(command)).retryForwardingDelivery(deliveryId);
      if (getOutputFormat() === 'json') return printJSON(res);
      const delivery = res.delivery;
      if (delivery.status === 'sent') success(`Forwarded to ${delivery.destination}`);
      else {
        process.exitCode = 1;
        info(`Status: ${delivery.status}${delivery.skip_reason ? ` (${delivery.skip_reason})` : ''}`);
        if (delivery.error) info(`Error: ${delivery.error}`);
      }
    });
}
