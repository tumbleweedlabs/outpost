import { describe, expect, it } from 'vitest';
import {
  createPillarForPath,
  createPillarOrder,
  getCreateMenuSections,
  isCreateQuery,
  matchCreateActions,
  orderedCreateActions,
  parseCreateQuery,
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
    expect(createPillarForPath('/tasks')).toBe('tasks');
    expect(createPillarForPath('/tasks/T-12')).toBe('tasks');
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
    expect(primaryCreateAction('tasks').buttonLabel).toBe('New task');
  });

  it('sorts active Pillar actions on top and one primary per unfocused Pillar in Navigation Rail order below', () => {
    const notes = getCreateMenuSections('notes', {
      'notes.fromTemplate': { hidden: true },
    });
    expect(notes.active.map((a) => a.label)).toEqual(['New note', 'New folder']);
    expect(notes.active.some((a) => /note folder/i.test(a.label))).toBe(false);
    expect(notes.other.map((a) => a.pillar)).toEqual([
      'mail',
      'calendar',
      'contacts',
      'tasks',
      'drive',
    ]);
    expect(notes.other.map((a) => a.label)).toEqual([
      'Compose',
      'New event',
      'New contact',
      'New task',
      'Upload files',
    ]);

    const drive = getCreateMenuSections('drive');
    expect(drive.active.map((a) => a.label)).toEqual([
      'Upload files',
      'Upload folder',
      'New folder',
    ]);
    expect(drive.other.map((a) => a.pillar)).toEqual([
      'mail',
      'calendar',
      'contacts',
      'tasks',
      'notes',
    ]);

    const calendar = getCreateMenuSections('calendar');
    expect(calendar.active.map((a) => a.label)).toEqual(['New event', 'New calendar']);
    expect(calendar.other.map((a) => a.pillar)).toEqual([
      'mail',
      'contacts',
      'tasks',
      'drive',
      'notes',
    ]);

    const contacts = getCreateMenuSections('contacts');
    expect(contacts.active.map((a) => a.label)).toEqual(['New contact', 'New address book']);
    expect(contacts.other.map((a) => a.pillar)).toEqual([
      'mail',
      'calendar',
      'tasks',
      'drive',
      'notes',
    ]);

    const tasks = getCreateMenuSections('tasks');
    expect(tasks.active.map((a) => a.label)).toEqual(['New task']);
    expect(tasks.other.map((a) => a.pillar)).toEqual([
      'mail',
      'calendar',
      'contacts',
      'drive',
      'notes',
    ]);

    const mail = getCreateMenuSections('mail');
    expect(mail.active.map((a) => a.label)).toEqual(['Compose', 'Meeting invite']);
    expect(mail.other.map((a) => a.pillar)).toEqual([
      'calendar',
      'contacts',
      'tasks',
      'drive',
      'notes',
    ]);
  });

  it('lists all six primary create actions in Navigation Rail order outside any Pillar', () => {
    const outside = getCreateMenuSections(null);
    expect(outside.active).toEqual([]);
    expect(outside.other.map((a) => a.pillar)).toEqual([...createPillarOrder]);
    expect(orderedCreateActions(null).map((a) => a.id)).toEqual([
      'mail.compose',
      'calendar.newEvent',
      'contacts.newContact',
      'tasks.newTask',
      'drive.upload',
      'notes.newNote',
    ]);
  });

  it('includes New from template in Notes when available', () => {
    const withTemplates = getCreateMenuSections('notes', {
      'notes.fromTemplate': { hidden: false },
    });
    expect(withTemplates.active.map((a) => a.label)).toEqual([
      'New note',
      'New folder',
      'New from template',
    ]);
  });

  describe('create: operator parsing and matching', () => {
    it('recognizes create: strictly at position 0 (case-insensitive) and rejects mid-query occurrences', () => {
      expect(isCreateQuery('create:')).toBe(true);
      expect(isCreateQuery('  create:note Q3 roadmap')).toBe(true);
      expect(isCreateQuery('CREATE:event Design review')).toBe(true);
      expect(isCreateQuery('Create: folder Projects')).toBe(true);

      // Mid-query or command-mode occurrences are NOT create commands.
      expect(isCreateQuery('foo create:note')).toBe(false);
      expect(isCreateQuery('how to create:event')).toBe(false);
      expect(isCreateQuery('> create:note')).toBe(false);
      expect(isCreateQuery('notes: create:note')).toBe(false);
      expect(isCreateQuery('"create:note"')).toBe(false);
      expect(isCreateQuery('create')).toBe(false);
      expect(isCreateQuery('created:2026-01-01')).toBe(false);
    });

    it('extracts action token and trailing title text including multi-word, quoted, and colon-containing titles', () => {
      expect(parseCreateQuery('create:')).toEqual({ rest: '', actionQuery: '', title: '' });
      expect(parseCreateQuery('create:   ')).toEqual({ rest: '', actionQuery: '', title: '' });
      expect(parseCreateQuery('create:note')).toEqual({
        rest: 'note',
        actionQuery: 'note',
        title: '',
      });
      expect(parseCreateQuery('create:note Q3 roadmap')).toEqual({
        rest: 'note Q3 roadmap',
        actionQuery: 'note',
        title: 'Q3 roadmap',
      });
      expect(parseCreateQuery('CREATE:event   Design review  ')).toEqual({
        rest: 'event   Design review  ',
        actionQuery: 'event',
        title: 'Design review',
      });
      // Preserves colons inside trailing title text.
      expect(parseCreateQuery('create:email Re: Weekly update')).toEqual({
        rest: 'email Re: Weekly update',
        actionQuery: 'email',
        title: 'Re: Weekly update',
      });
      expect(parseCreateQuery('create:event 1:1 with Samira')).toEqual({
        rest: 'event 1:1 with Samira',
        actionQuery: 'event',
        title: '1:1 with Samira',
      });
      // Unwraps a single quoted title while keeping internal quotes intact.
      expect(parseCreateQuery('create:note "Q3: roadmap & goals"')).toEqual({
        rest: 'note "Q3: roadmap & goals"',
        actionQuery: 'note',
        title: 'Q3: roadmap & goals',
      });
      expect(parseCreateQuery('create:note Notes on "Apollo" launch')).toEqual({
        rest: 'note Notes on "Apollo" launch',
        actionQuery: 'note',
        title: 'Notes on "Apollo" launch',
      });
      expect(parseCreateQuery('create:note "Alpha" and "Beta"')).toEqual({
        rest: 'note "Alpha" and "Beta"',
        actionQuery: 'note',
        title: '"Alpha" and "Beta"',
      });
      // Multi-word action labels and partial label prefixes.
      expect(parseCreateQuery('create:new')).toEqual({
        rest: 'new',
        actionQuery: 'new',
        title: '',
      });
      expect(parseCreateQuery('create:new f')).toEqual({
        rest: 'new f',
        actionQuery: 'new f',
        title: '',
      });
      expect(parseCreateQuery('create:new note Q3 roadmap')).toEqual({
        rest: 'new note Q3 roadmap',
        actionQuery: 'new note',
        title: 'Q3 roadmap',
      });
      expect(parseCreateQuery('create:new folder Projects')).toEqual({
        rest: 'new folder Projects',
        actionQuery: 'new folder',
        title: 'Projects',
      });
      expect(parseCreateQuery('create:new address book Clients')).toEqual({
        rest: 'new address book Clients',
        actionQuery: 'new address book',
        title: 'Clients',
      });
      expect(parseCreateQuery('create:address book Clients')).toEqual({
        rest: 'address book Clients',
        actionQuery: 'address book',
        title: 'Clients',
      });
      expect(parseCreateQuery('foo create:note Q3 roadmap')).toBeNull();
    });

    it('returns the exact active-Pillar-first list and labels as Split + New when typing create:', () => {
      const notesAvailability = { 'notes.fromTemplate': { hidden: true } };
      const notesMatch = matchCreateActions('create:', 'notes', notesAvailability)!;
      expect(notesMatch.parsed).toEqual({ rest: '', actionQuery: '', title: '' });
      expect(notesMatch.actions.map((a) => a.label)).toEqual(
        orderedCreateActions('notes', notesAvailability).map((a) => a.label),
      );
      expect(notesMatch.actions.map((a) => a.label)).toEqual([
        'New note',
        'New folder',
        'Compose',
        'New event',
        'New contact',
        'New task',
        'Upload files',
      ]);

      const outsideMatch = matchCreateActions('create:', null)!;
      expect(outsideMatch.actions.map((a) => a.id)).toEqual([
        'mail.compose',
        'calendar.newEvent',
        'contacts.newContact',
        'tasks.newTask',
        'drive.upload',
        'notes.newNote',
      ]);
    });

    it('ranks exact action tokens first without breaking active-Pillar-first ordering on ties', () => {
      // On Drive, create:folder ranks New folder above Upload folder.
      const driveFolder = matchCreateActions('create:folder Projects', 'drive')!;
      expect(driveFolder.parsed.title).toBe('Projects');
      expect(driveFolder.actions[0]?.id).toBe('drive.newFolder');

      // On Calendar, create:calendar ranks New calendar above New event.
      const calNew = matchCreateActions('create:calendar Team', 'calendar')!;
      expect(calNew.parsed.title).toBe('Team');
      expect(calNew.actions[0]?.id).toBe('calendar.newCalendar');

      // On Notes, create:note targets New note.
      const noteNew = matchCreateActions('create:note Q3 roadmap', 'notes')!;
      expect(noteNew.parsed.title).toBe('Q3 roadmap');
      expect(noteNew.actions[0]?.id).toBe('notes.newNote');

      // On Notes, create:folder targets Notes New folder.
      const notesFolder = matchCreateActions('create:folder Specs', 'notes')!;
      expect(notesFolder.parsed.title).toBe('Specs');
      expect(notesFolder.actions[0]?.id).toBe('notes.newFolder');

      // Cross-Pillar shortcuts from Drive.
      expect(matchCreateActions('create:email Weekly update', 'drive')?.actions[0]?.id).toBe(
        'mail.compose',
      );
      expect(matchCreateActions('create:event Design review', 'drive')?.actions[0]?.id).toBe(
        'calendar.newEvent',
      );
      expect(matchCreateActions('create:contact Ada Lovelace', 'drive')?.actions[0]?.id).toBe(
        'contacts.newContact',
      );
      expect(matchCreateActions('create:task Call plumber', 'drive')?.actions[0]?.id).toBe(
        'tasks.newTask',
      );
      expect(matchCreateActions('create:note Q3 roadmap', 'drive')?.actions[0]?.id).toBe(
        'notes.newNote',
      );

      // Contacts address book aliases.
      expect(matchCreateActions('create:addressbook Clients', 'contacts')?.actions[0]?.id).toBe(
        'contacts.newAddressBook',
      );

      // Mail meeting invite aliases on Mail.
      const mailInvite = matchCreateActions('create:invite Weekly sync', 'mail')!;
      expect(mailInvite.parsed.title).toBe('Weekly sync');
      expect(mailInvite.actions[0]?.id).toBe('mail.meetingInvite');
      const mailMeetingInvite = matchCreateActions('create:meeting invite Roadmap review', 'mail')!;
      expect(mailMeetingInvite.parsed.title).toBe('Roadmap review');
      expect(mailMeetingInvite.actions[0]?.id).toBe('mail.meetingInvite');

      // Partial prefix preserves active-Pillar-first order.
      const partialNew = matchCreateActions('create:new', 'drive')!;
      expect(partialNew.actions.map((a) => a.id)).toEqual([
        'drive.newFolder',
        'calendar.newEvent',
        'contacts.newContact',
        'tasks.newTask',
        'notes.newNote',
      ]);

      // Unknown token returns empty actions.
      expect(matchCreateActions('create:zzzz something', 'notes')?.actions).toEqual([]);
    });
  });
});
