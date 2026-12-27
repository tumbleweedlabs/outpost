import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MailFolder, MailRule, MailRuleRunResult } from './api';

vi.mock('../components/ui/confirm-dialog', () => ({
  ConfirmDialog: ({
    title,
    testID,
    message,
    confirmLabel,
  }: {
    title: string;
    testID?: string;
    message?: ReactNode;
    confirmLabel: string;
  }) => (
    <div role="alertdialog" data-testid={testID ?? 'confirm-dialog'} aria-label={title}>
      <h2>{title}</h2>
      <div>{message}</div>
      <button type="button">{confirmLabel}</button>
    </div>
  ),
}));

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({
    title,
    testID,
    children,
  }: {
    title: string;
    testID: string;
    children: ReactNode;
  }) => (
    <div role="dialog" data-testid={testID} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));

import {
  handleAfterMailRuleSave,
  MailRuleDialog,
  shouldPreviewMailRuleInboxRun,
} from './rule-dialog';
import { MailRuleRunDialog } from './rule-run-dialog';

function renderWithQuery(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function makeRule(overrides: Partial<MailRule> = {}): MailRule {
  return {
    id: 'mrl_1',
    name: 'No matches yet',
    mail_account_id: '',
    enabled: true,
    position: 0,
    match_mode: 'all',
    conditions: [{ field: 'from', operator: 'contains', value: 'nobody@never.test' }],
    actions: [{ type: 'star' }],
    stop_processing: false,
    show_as_view: false,
    view_name: '',
    missing_folder: false,
    match_count: 0,
    last_matched_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    etag: 'W/"mrl_1:1"',
    ...overrides,
  };
}

function makePreview(overrides: Partial<MailRuleRunResult> = {}): MailRuleRunResult {
  return {
    matched_count: 0,
    applied_count: 0,
    skipped_count: 0,
    truncated: false,
    background: false,
    ...overrides,
  };
}

describe('handleAfterMailRuleSave', () => {
  it('only previews Inbox runs when applyExisting is checked and the rule has Inbox actions', () => {
    expect(shouldPreviewMailRuleInboxRun(false, 1)).toBe(false);
    expect(shouldPreviewMailRuleInboxRun(true, 0)).toBe(false);
    expect(shouldPreviewMailRuleInboxRun(true, 1)).toBe(true);
  });

  it('calls onSaved and closes immediately without dry-run preview when applyExisting is not requested', () => {
    const rule = makeRule();
    const runPreview = vi.fn();
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();
    const notify = vi.fn();
    const close = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: false,
      shouldPreviewInboxRun: false,
      runPreview,
      onSaved,
      onRunPreview,
      notify,
      close,
    });

    expect(runPreview).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledWith(rule);
    expect(onRunPreview).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes with a quiet zero-match toast and no confirm dialog on Create when 0 non-truncated messages match', () => {
    const rule = makeRule({ name: 'No matches yet' });
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();
    const notify = vi.fn();
    const close = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: false,
      shouldPreviewInboxRun: true,
      runPreview: (id, callbacks) => {
        expect(id).toBe('mrl_1');
        callbacks.onSuccess(makePreview({ matched_count: 0, truncated: false }));
      },
      onSaved,
      onRunPreview,
      notify,
      close,
    });

    expect(notify).toHaveBeenCalledWith({
      message: 'Created rule "No matches yet" · No existing Inbox messages matched',
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onRunPreview).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('uses Saved copy for the zero-match toast on Edit', () => {
    const rule = makeRule({ name: 'Receipts' });
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();
    const notify = vi.fn();
    const close = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: true,
      shouldPreviewInboxRun: true,
      runPreview: (_id, callbacks) => {
        callbacks.onSuccess(makePreview({ matched_count: 0, truncated: false }));
      },
      onSaved,
      onRunPreview,
      notify,
      close,
    });

    expect(notify).toHaveBeenCalledWith({
      message: 'Saved rule "Receipts" · No existing Inbox messages matched',
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onRunPreview).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('opens the shared preview/confirm dialog via onRunPreview when existing Inbox messages match', () => {
    const rule = makeRule({ name: 'Receipts' });
    const preview = makePreview({ matched_count: 3, truncated: false });
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();
    const notify = vi.fn();
    const close = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: true,
      shouldPreviewInboxRun: true,
      runPreview: (_id, callbacks) => {
        callbacks.onSuccess(preview);
      },
      onSaved,
      onRunPreview,
      notify,
      close,
    });

    expect(onSaved).toHaveBeenCalledWith(rule);
    expect(onRunPreview).toHaveBeenCalledWith(rule, preview);
    expect(notify).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('still opens the preview/confirm dialog when truncated is true even if matched_count is 0', () => {
    const rule = makeRule({ name: 'Bulk rule' });
    const preview = makePreview({ matched_count: 0, truncated: true });
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();
    const notify = vi.fn();
    const close = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: false,
      shouldPreviewInboxRun: true,
      runPreview: (_id, callbacks) => {
        callbacks.onSuccess(preview);
      },
      onSaved,
      onRunPreview,
      notify,
      close,
    });

    expect(onSaved).toHaveBeenCalledWith(rule);
    expect(onRunPreview).toHaveBeenCalledWith(rule, preview);
    expect(notify).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('surfaces an error toast and closes if dry-run preview fails on Create or Edit', () => {
    const rule = makeRule({ name: 'Invoices' });
    const createNotify = vi.fn();
    const createClose = vi.fn();
    const onSaved = vi.fn();
    const onRunPreview = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: false,
      shouldPreviewInboxRun: true,
      runPreview: (_id, callbacks) => {
        callbacks.onError(new Error('backend busy'));
      },
      onSaved,
      onRunPreview,
      notify: createNotify,
      close: createClose,
    });

    expect(createNotify).toHaveBeenCalledWith({
      tone: 'error',
      message: 'Created rule "Invoices", but could not check Inbox',
      detail: 'backend busy',
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onRunPreview).not.toHaveBeenCalled();
    expect(createClose).toHaveBeenCalledTimes(1);

    const editNotify = vi.fn();
    const editClose = vi.fn();

    handleAfterMailRuleSave(rule, {
      isEdit: true,
      shouldPreviewInboxRun: true,
      runPreview: (_id, callbacks) => {
        callbacks.onError('non-error failure');
      },
      notify: editNotify,
      close: editClose,
    });

    expect(editNotify).toHaveBeenCalledWith({
      tone: 'error',
      message: 'Saved rule "Invoices", but could not check Inbox',
      detail: undefined,
    });
    expect(editClose).toHaveBeenCalledTimes(1);
  });
});

describe('MailRuleDialog and MailRuleRunDialog markup', () => {
  it('hides the apply-existing checkbox until an Inbox action is selected, and defaults it unchecked on Create and Edit', () => {
    const emptyCreateHtml = renderWithQuery(
      <MailRuleDialog userID="usr_1" close={() => {}} />,
    );
    expect(emptyCreateHtml).toContain('data-testid="mail-rule-dialog"');
    expect(emptyCreateHtml).toContain('Create rule');
    expect(emptyCreateHtml).not.toContain('data-testid="mail-rule-apply-existing"');

    const viewOnlyHtml = renderWithQuery(
      <MailRuleDialog
        userID="usr_1"
        initial={{ show_as_view: true, actions: [] }}
        close={() => {}}
      />,
    );
    expect(viewOnlyHtml).not.toContain('data-testid="mail-rule-apply-existing"');

    const prefilledActionHtml = renderWithQuery(
      <MailRuleDialog
        userID="usr_1"
        initial={{ actions: [{ type: 'archive' }] }}
        close={() => {}}
      />,
    );
    expect(prefilledActionHtml).toContain('data-testid="mail-rule-apply-existing"');
    expect(prefilledActionHtml).not.toContain('data-testid="mail-rule-apply-existing" checked');

    const editHtml = renderWithQuery(
      <MailRuleDialog userID="usr_1" rule={makeRule()} close={() => {}} />,
    );
    expect(editHtml).toContain('Edit mail rule');
    expect(editHtml).toContain('Save rule');
    expect(editHtml).toContain('data-testid="mail-rule-apply-existing"');
    expect(editHtml).not.toContain('data-testid="mail-rule-apply-existing" checked');
  });

  it('renders zero-match close dialog, synchronous confirm dialog, and truncated background confirm dialog', () => {
    const folders: MailFolder[] = [
      {
        id: 'fld_receipts',
        account_id: 'mac_1',
        imap_name: 'Receipts',
        display_name: 'Receipts',
        delimiter: '/',
        role: '',
        selectable: true,
        unread_count: 0,
        total_count: 0,
      },
    ];

    const zeroHtml = renderWithQuery(
      <MailRuleRunDialog
        userID="usr_1"
        folders={folders}
        preview={{ rule: makeRule(), result: makePreview({ matched_count: 0, truncated: false }) }}
        close={() => {}}
      />,
    );
    expect(zeroHtml).toContain('No current Inbox messages match this rule.');
    expect(zeroHtml).toContain('>Close</button>');
    expect(zeroHtml).not.toContain('data-testid="mail-rule-run-actions"');
    expect(zeroHtml).not.toContain('data-testid="mail-rule-run-no-undo"');

    const matchHtml = renderWithQuery(
      <MailRuleRunDialog
        userID="usr_1"
        folders={folders}
        preview={{
          rule: makeRule({
            name: 'Archive receipts',
            actions: [{ type: 'move_to_folder', folder_id: 'fld_receipts' }],
            conditions: [
              { field: 'mailing_list', operator: 'is_true' },
              { field: 'body', operator: 'contains', value: 'paid' },
            ],
            missing_folder: true,
          }),
          result: makePreview({ matched_count: 1, truncated: false }),
        }}
        close={() => {}}
      />,
    );
    expect(matchHtml).toContain('This rule matches 1 message currently in Inbox.');
    expect(matchHtml).toContain('Actions: Move to Receipts.');
    expect(matchHtml).toContain('data-testid="mail-rule-run-list-note"');
    expect(matchHtml).toContain('data-testid="mail-rule-run-body-note"');
    expect(matchHtml).toContain('data-testid="mail-rule-run-missing-folder"');
    expect(matchHtml).toContain('data-testid="mail-rule-run-no-undo"');
    expect(matchHtml).toContain('Apply to 1 message');

    const truncatedHtml = renderWithQuery(
      <MailRuleRunDialog
        userID="usr_1"
        folders={folders}
        preview={{
          rule: makeRule({ name: 'Bulk star' }),
          result: makePreview({ matched_count: 0, truncated: true }),
        }}
        close={() => {}}
      />,
    );
    expect(truncatedHtml).toContain(
      '0 of the newest 2,000 Inbox messages match this rule. Older Inbox messages may still match.',
    );
    expect(truncatedHtml).toContain('data-testid="mail-rule-run-truncated"');
    expect(truncatedHtml).toContain('data-testid="mail-rule-run-actions"');
    expect(truncatedHtml).toContain('data-testid="mail-rule-run-no-undo"');
    expect(truncatedHtml).toContain('Run in background');
  });
});
