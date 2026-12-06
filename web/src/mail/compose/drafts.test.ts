import { describe, expect, it } from 'vitest';
import type { MailIdentity } from '../identities';
import { isUntouchedNewCompose, type ComposeFields } from './drafts';

function emptyFields(patch: Partial<ComposeFields> = {}): ComposeFields {
  return {
    accountID: 'acc-1',
    identityID: '',
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    bodyHTML: '',
    quoteHTML: '',
    source: null,
    attachments: [],
    inlineImages: [],
    plainText: null,
    bodyText: '',
    ...patch,
  };
}

const signature: MailIdentity = {
  id: 'id-1',
  account_id: 'acc-1',
  email: 'alice@example.test',
  display_name: 'Alice',
  reply_to: '',
  is_primary: true,
  signature_html: '<p>Best,<br>Alice</p>',
  signature_text: 'Best,\nAlice',
  signature_on_replies: false,
  etag: 'etag-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

describe('isUntouchedNewCompose', () => {
  it('returns true for a brand new empty compose session', () => {
    expect(isUntouchedNewCompose({
      isReopenedDraft: false,
      isReplyOrForward: false,
      hasSavedDraft: false,
      fields: emptyFields(),
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(true);
  });

  it('returns true when only the untouched default plain-text signature is present', () => {
    expect(isUntouchedNewCompose({
      isReopenedDraft: false,
      isReplyOrForward: false,
      hasSavedDraft: false,
      fields: emptyFields({
        plainText: true,
        bodyText: '\n\n-- \nBest,\nAlice',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(true);
  });

  it('returns false when the default plain-text signature has been edited', () => {
    expect(isUntouchedNewCompose({
      isReopenedDraft: false,
      isReplyOrForward: false,
      hasSavedDraft: false,
      fields: emptyFields({
        plainText: true,
        bodyText: 'Hi!\n\n-- \nBest,\nAlice',
      }),
      signature,
      hasUncommittedRecipients: false,
      hasUploads: false,
    })).toBe(false);
  });

  it('returns false when text, recipients, attachments, uploads, or uncommitted recipients exist', () => {
    const base = {
      isReopenedDraft: false,
      isReplyOrForward: false,
      hasSavedDraft: false,
      hasUncommittedRecipients: false,
      hasUploads: false,
    };
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ subject: 'Hi' }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ bodyHTML: '<p>Hello</p>' }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ plainText: true, bodyText: 'Hello' }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ to: ['bob@example.test'] }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ cc: ['bob@example.test'] }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ bcc: ['bob@example.test'] }) })).toBe(false);
    expect(isUntouchedNewCompose({
      ...base,
      fields: emptyFields({
        attachments: [{ id: 'att-1', sourcePartID: '', filename: 'a.txt', contentType: 'text/plain', sizeBytes: 12 }],
      }),
    })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields({ bodyHTML: '<p><img src="/img.png"></p>' }) })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields(), hasUncommittedRecipients: true })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, fields: emptyFields(), hasUploads: true })).toBe(false);
  });

  it('returns false for reopened drafts, replies, forwards, and already-saved drafts even when blank', () => {
    const base = {
      fields: emptyFields(),
      hasUncommittedRecipients: false,
      hasUploads: false,
    };
    expect(isUntouchedNewCompose({ ...base, isReopenedDraft: true, isReplyOrForward: false, hasSavedDraft: false })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, isReopenedDraft: false, isReplyOrForward: true, hasSavedDraft: false })).toBe(false);
    expect(isUntouchedNewCompose({ ...base, isReopenedDraft: false, isReplyOrForward: false, hasSavedDraft: true })).toBe(false);
  });
});
