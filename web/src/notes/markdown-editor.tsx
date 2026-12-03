import { Compartment, EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { Info } from 'lucide-react';
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { useDriveUploads } from '../drive/uploads';
import { RelatedNotes } from './related-notes';
import { wikilinkScope } from './wikilink-editor';
import { frontmatterRange, leadingHeading } from './frontmatter';
import { NoteOutline } from './note-outline';
import { searchHighlight, searchTerms } from './search-highlight';
import type { SourcePatch } from './note-properties';
import type { NoteDocument } from './api';
import { AttachmentPicker } from './attachment-picker';
import { useAttachments } from './use-attachments';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  propertyEdit,
  serializeEditorDoc,
  type EditorMode,
} from './editor-buffer';
import type { OpenTemplatePicker } from './styled-actions';
import { emptyFormatState, FormatBar, readFormatState, sameFormatState, type FormatState } from './format-bar';

const NoteProperties = lazy(() => import('./note-properties').then((module) => ({ default: module.NoteProperties })));

function editorPosition(view: EditorView, source: string, position: number) {
  if (view.state.lineBreak === '\r\n') {
    return position - (source.slice(0, position).split('\r\n').length - 1);
  }
  return position;
}

export interface MarkdownEditorProps {
  /** Changing docKey replaces the source and its history inside the open editor. */
  docKey: string;
  userID: string;
  note: NoteDocument;
  initialContent: string;
  mode: EditorMode;
  propertiesDisabled?: boolean;
  onChange: (nextContent: string) => void;
  onToggleMode: () => void;
  editorViewRef?: React.MutableRefObject<EditorView | null>;
  openTemplate?: OpenTemplatePicker;
  /** Where the Note info button (Properties, Outline & links) goes, in the editor toolbar. */
  infoSlot?: HTMLElement | null;
  /** Where the formatting bar goes, in the editor header. Without one it sits above the text. */
  formatSlot?: HTMLElement | null;
  /** Reports the note's leading `# Heading`, or null when the body does not start with one. */
  onLeadingHeading?: (heading: string | null) => void;
  /** A Notes search whose words are marked in the text. */
  highlight?: string;
}


export function MarkdownEditor({
  docKey,
  userID,
  note,
  initialContent,
  mode,
  propertiesDisabled = false,
  onChange,
  onToggleMode,
  editorViewRef,
  openTemplate,
  infoSlot,
  formatSlot,
  onLeadingHeading,
  highlight,
}: MarkdownEditorProps) {
  const [source, setSource] = useState(initialContent);
  const [linkNotice, setLinkNotice] = useState('');
  const [formatState, setFormatState] = useState<FormatState>(emptyFormatState);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { canWrite } = useDriveUploads();
  const openingLine = useSearch({ strict: false, select: (search) => search.line });
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineSource = useDeferredValue(outlineOpen ? source : '');
  const propertiesID = useId();
  const attachments = useAttachments(userID, note);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const modeCompartmentRef = useRef<Compartment | null>(null);
  const initialModeRef = useRef(mode);
  const initialContentRef = useRef(initialContent);
  const currentKey = useRef(docKey);
  const onChangeRef = useRef(onChange);
  const onToggleModeRef = useRef(onToggleMode);
  const openTemplateRef = useRef(openTemplate);

  const openLink = useCallback((id: string, line?: number) => {
    if (id === note.id) {
      const view = viewRef.current;
      if (view && line && line <= view.state.doc.lines) revealPosition(view, view.state.doc.line(line).from);
      return;
    }
    void navigate({ to: '/notes/$noteId', params: { noteId: id }, search: line ? { line } : {} });
  }, [navigate, note.id]);

  const scopes = useMemo(() => [
    attachments.scope,
    note.in_note_folder ? wikilinkScope.of({
      queryClient, userID, noteID: note.id, notePath: note.path, canCreate: canWrite,
      open: openLink, announce: setLinkNotice,
    }) : [],
  ], [attachments.scope, canWrite, note.id, note.in_note_folder, note.path, openLink, queryClient, userID]);
  const scopeCompartment = useRef(new Compartment());
  const highlightKey = searchTerms(highlight).join('\u0000');
  const highlightExtension = useMemo(() => searchHighlight(highlightKey ? highlightKey.split('\u0000') : []), [highlightKey]);
  const highlightCompartment = useRef(new Compartment());
  const highlightRef = useRef(highlightExtension);
  highlightRef.current = highlightExtension;
  const scopeRef = useRef(scopes);
  scopeRef.current = scopes;

  initialModeRef.current = mode;
  initialContentRef.current = initialContent;
  onChangeRef.current = onChange;
  onToggleModeRef.current = onToggleMode;
  openTemplateRef.current = openTemplate;

  function buildState(doc: string, mode: EditorMode, compartment: Compartment) {
    return createMarkdownEditorState({
      doc,
      mode,
      modeCompartment: compartment,
      resourceExtensions: [
        attachments.extensions,
        scopeCompartment.current.of(scopeRef.current),
        highlightCompartment.current.of(highlightRef.current),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged && !update.selectionSet && !update.focusChanged) return;
          const next = readFormatState(update.state);
          setFormatState((current) => sameFormatState(current, next) ? current : next);
        }),
      ],
      openTemplate: openTemplateRef.current,
      onToggleMode: () => onToggleModeRef.current(),
      onDocChange(nextDoc) {
        setSource(nextDoc);
        onChangeRef.current(nextDoc);
      },
    });
  }

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const modeCompartment = new Compartment();
    modeCompartmentRef.current = modeCompartment;

    const state = buildState(initialContentRef.current, initialModeRef.current, modeCompartment);
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (editorViewRef) editorViewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
      modeCompartmentRef.current = null;
      if (editorViewRef) editorViewRef.current = null;
    };
  }, [editorViewRef, attachments.extensions]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    const compartment = modeCompartmentRef.current;
    if (!view || !compartment || currentKey.current === docKey) return;
    currentKey.current = docKey;

    const state = buildState(initialContent, initialModeRef.current, compartment);
    const previous = view.state.selection;
    const clamp = (position: number) => Math.min(position, state.doc.length);
    const selection = EditorSelection.create(
      previous.ranges.map(({ anchor, head }) => EditorSelection.range(clamp(anchor), clamp(head))),
      previous.mainIndex,
    );
    const { scrollTop, scrollLeft } = view.scrollDOM;
    view.setState(state.update({ selection }).state);
    view.scrollDOM.scrollTop = scrollTop;
    view.scrollDOM.scrollLeft = scrollLeft;
    setSource(initialContent);
  }, [docKey, initialContent]);

  // Single-buffer Compartment reconfiguration: preserves cursor, selection,
  // viewport scroll anchor, undo/redo history, and untouched document bytes.
  useEffect(() => {
    const view = viewRef.current;
    const compartment = modeCompartmentRef.current;
    if (!view || !compartment) return;

    view.dispatch({
      effects: compartment.reconfigure(
        mode === 'styled' ? createStyledExtension(openTemplate) : createRawExtension(),
      ),
    });
  }, [mode, openTemplate]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: scopeCompartment.current.reconfigure(scopes) });
  }, [scopes]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: highlightCompartment.current.reconfigure(highlightExtension) });
  }, [highlightExtension]);

  useEffect(() => {
    const view = viewRef.current;
    if (view && openingLine && openingLine <= view.state.doc.lines) {
      revealPosition(view, view.state.doc.line(openingLine).from);
    }
  }, [note.id, openingLine]);

  const heading = leadingHeading(source);
  const reportHeading = useEffectEvent((value: string | null) => onLeadingHeading?.(value));
  useEffect(() => reportHeading(heading), [heading]);

  const frontmatter = frontmatterRange(source);
  const yaml = frontmatter ? source.slice(frontmatter.from, frontmatter.to) : '';
  const bomLength = source.startsWith('\uFEFF') ? 1 : 0;
  const incomplete = !frontmatter && /^---(?:\r?\n|$)/.test(source.slice(bomLength));

  function revealPosition(view: EditorView, position: number) {
    view.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: 'center' }) });
    view.focus();
  }

  function openRaw() {
    const view = viewRef.current;
    if (!view) return;
    if (mode !== 'raw') onToggleMode();
    revealPosition(view, frontmatter ? editorPosition(view, source, frontmatter.from) : 0);
  }

  function applyProperties(patches: readonly SourcePatch[]) {
    const view = viewRef.current;
    if (!view || propertiesDisabled) return;
    if (serializeEditorDoc(view.state) !== source) throw new Error('The note changed. Reopen Properties and try again.');
    if (!frontmatter) {
      const line = view.state.lineBreak;
      view.dispatch({
        changes: { from: bomLength, insert: `---${line}${patches[0]!.insert}---${line}` },
        annotations: propertyEdit.of(true),
      });
      return;
    }
    view.dispatch({
      changes: patches.map(({ from, to, insert }) => ({
        from: editorPosition(view, source, frontmatter.from + from),
        to: editorPosition(view, source, frontmatter.from + to),
        insert,
      })),
      annotations: propertyEdit.of(true),
    });
  }

  function jumpToHeading(position: number) {
    const view = viewRef.current;
    if (view && outlineSource === serializeEditorDoc(view.state)) {
      revealPosition(view, editorPosition(view, outlineSource, position));
    }
  }

  return (
    <div className="notes-document-editing">
      {infoSlot && createPortal(
        <Popover label="Note info" side="bottom" align="end" className="notes-info-popover" testID="note-info"
          trigger={<IconButton icon={Info} label="Note info" />}>
          <Suspense fallback={<p className="notes-properties" role="status">Loading properties…</p>}>
            <NoteProperties userID={userID} inNotesTree={note.in_note_folder} yaml={yaml} hasFrontmatter={Boolean(frontmatter) || incomplete} incomplete={incomplete}
              disabled={propertiesDisabled} lineBreak={viewRef.current?.state.lineBreak ?? '\n'} summaryID={propertiesID}
              onRaw={openRaw} onApply={applyProperties} />
          </Suspense>
          <details className="notes-outline" onToggle={(event) => setOutlineOpen(event.currentTarget.open)}>
            <summary>{note.in_note_folder ? 'Outline & links' : 'Outline'}</summary>
            {outlineOpen && <>
              {note.in_note_folder && <h2>Outline</h2>}
              <NoteOutline source={outlineSource} onJump={jumpToHeading} />
              {note.in_note_folder && <RelatedNotes noteID={note.id} userID={userID} open={openLink} />}
            </>}
          </details>
        </Popover>,
        infoSlot,
      )}
      {linkNotice && <p className="notes-editor-status drive-error" role="status">{linkNotice}</p>}
      {attachments.notice && <p className="notes-editor-status drive-error" role="status">{attachments.notice}</p>}
      {formatSlot ? createPortal(<FormatBar viewRef={viewRef} active={formatState} />, formatSlot)
        : <FormatBar viewRef={viewRef} active={formatState} />}
      <div ref={hostRef} className="notes-editor-host" data-testid="markdown-editor" data-mode={mode} />
      {attachments.picker && (
        <AttachmentPicker userID={userID} initialQuery={attachments.picker.query}
          error={attachments.pickerError} pending={attachments.picking}
          close={attachments.closePicker} pick={(id) => void attachments.pick(id)} />
      )}
    </div>
  );
}
