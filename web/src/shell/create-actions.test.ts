import { describe, expect, it } from 'vitest';
import {
  createPillarForPath,
  createPillarOrder,
  getCreateMenuSections,
  orderedCreateActions,
  primaryCreateAction,
} from './create-actions';

describe('Universal Create actions', () => {
  it('maps Pillar routes to CreatePillar and returns null outside Pillars', () => {
    expect(createPillarForPath('/mail')).toBe('mail');
    expect(createPillarForPath('/mail/inbox')).toBe('mail');
    expect(createPillarForPath('/drive')).toBe('drive');
    expect(createPillarForPath('/notes')).toBe('notes');
    expect(createPillarForPath('/notes/itm_123')).toBe('notes');
    expect(createPillarForPath('/calendar')).toBe('calendar');
    expect(createPillarForPath('/contacts')).toBe('contacts');
    expect(createPillarForPath('/settings')).toBeNull();
    expect(createPillarForPath('/settings/shortcuts')).toBeNull();
    expect(createPillarForPath('/admin')).toBeNull();
  });

  it('keeps existing accessible button labels for every Pillar primary action', () => {
    expect(primaryCreateAction('mail').buttonLabel).toBe('Compose');
    expect(primaryCreateAction('drive').buttonLabel).toBe('Upload');
    expect(primaryCreateAction('notes').buttonLabel).toBe('New note');
    expect(primaryCreateAction('calendar').buttonLabel).toBe('New event');
    expect(primaryCreateAction('contacts').buttonLabel).toBe('New contact');
  });

  it('sorts active Pillar actions on top and one primary per unfocused Pillar in Navigation Rail order below', () => {
    const notes = getCreateMenuSections('notes', {
      'notes.fromTemplate': { hidden: true },
    });
    expect(notes.active.map((a) => a.label)).toEqual(['New note', 'New folder', "Today's note"]);
    expect(notes.active.some((a) => /note folder/i.test(a.label))).toBe(false);
    expect(notes.other.map((a) => a.pillar)).toEqual(['mail', 'drive', 'calendar', 'contacts']);
    expect(notes.other.map((a) => a.label)).toEqual(['Compose', 'Upload files', 'New event', 'New contact']);

    const drive = getCreateMenuSections('drive');
    expect(drive.active.map((a) => a.label)).toEqual(['Upload files', 'Upload folder', 'New folder']);
    expect(drive.other.map((a) => a.pillar)).toEqual(['mail', 'notes', 'calendar', 'contacts']);

    const calendar = getCreateMenuSections('calendar');
    expect(calendar.active.map((a) => a.label)).toEqual(['New event', 'New calendar']);
    expect(calendar.other.map((a) => a.pillar)).toEqual(['mail', 'drive', 'notes', 'contacts']);

    const contacts = getCreateMenuSections('contacts');
    expect(contacts.active.map((a) => a.label)).toEqual(['New contact', 'New address book']);
    expect(contacts.other.map((a) => a.pillar)).toEqual(['mail', 'drive', 'notes', 'calendar']);
  });

  it('lists all five primary create actions in Navigation Rail order outside any Pillar', () => {
    const outside = getCreateMenuSections(null);
    expect(outside.active).toEqual([]);
    expect(outside.other.map((a) => a.pillar)).toEqual([...createPillarOrder]);
    expect(orderedCreateActions(null).map((a) => a.id)).toEqual([
      'mail.compose',
      'drive.upload',
      'notes.newNote',
      'calendar.newEvent',
      'contacts.newContact',
    ]);
  });

  it('includes New from template in Notes when available', () => {
    const withTemplates = getCreateMenuSections('notes', {
      'notes.fromTemplate': { hidden: false },
    });
    expect(withTemplates.active.map((a) => a.label)).toEqual([
      'New note',
      'New folder',
      "Today's note",
      'New from template',
    ]);
  });
});
