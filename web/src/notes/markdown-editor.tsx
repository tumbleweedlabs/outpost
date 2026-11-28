import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { lazy, Suspense, useDeferredValue, useEffect, useId, useRef, useState } from 'react';
import { frontmatterRange } from './frontmatter';
import { NoteOutline } from './note-outline';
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

const NoteProperties = lazy(() => import('./note-properties').then((module) => ({ default: module.NoteProperties })));

function editorPosition(view: EditorView, source: string, position: number) {
  if (view.state.lineBreak === '\r\n') {
    return position - (source.slice(0, position).split('\r\n').length - 1);
  }
  return position;
}

export interface MarkdownEditorProps {
  /** Changing docKey mounts a fresh single-buffer EditorView (e.g. switching notes or explicit Reload latest). */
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
}: MarkdownEditorProps) {
  const [source, setSource] = useState(initialContent);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineSource = useDeferredValue(outlineOpen ? source : '');
  const propertiesID = useId();
  const attachments = useAttachments(userID, note);
  const scopeCompartment = useRef(new Compartment());
  const scopeRef = useRef(attachments.scope);
  scopeRef.current = attachments.scope;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const modeCompartmentRef = useRef<Compartment | null>(null);
  const initialModeRef = useRef(mode);
  const initialContentRef = useRef(initialContent);
  const onChangeRef = useRef(onChange);
  const onToggleModeRef = useRef(onToggleMode);
  const openTemplateRef = useRef(openTemplate);

  initialModeRef.current = mode;
  initialContentRef.current = initialContent;
  onChangeRef.current = onChange;
  onToggleModeRef.current = onToggleMode;
  openTemplateRef.current = openTemplate;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const modeCompartment = new Compartment();
    modeCompartmentRef.current = modeCompartment;

    const state = createMarkdownEditorState({
      doc: initialContentRef.current,
      mode: initialModeRef.current,
      modeCompartment,
      attachmentExtensions: [attachments.extensions, scopeCompartment.current.of(scopeRef.current)],
      onToggleMode: () => onToggleModeRef.current(),
      onDocChange: (nextDoc) => {
        setSource(nextDoc);
        onChangeRef.current(nextDoc);
      },
      openTemplate: openTemplateRef.current,
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    if (editorViewRef) editorViewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
      modeCompartmentRef.current = null;
      if (editorViewRef) editorViewRef.current = null;
    };
  }, [docKey, editorViewRef, attachments.extensions]);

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
    viewRef.current?.dispatch({ effects: scopeCompartment.current.reconfigure(attachments.scope) });
  }, [attachments.scope]);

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
      <Suspense fallback={<p className="notes-properties" role="status">Loading properties…</p>}>
        <NoteProperties yaml={yaml} hasFrontmatter={Boolean(frontmatter) || incomplete} incomplete={incomplete}
          disabled={propertiesDisabled} lineBreak={viewRef.current?.state.lineBreak ?? '\n'} summaryID={propertiesID}
          onRaw={openRaw} onApply={applyProperties} />
      </Suspense>
      <details className="notes-outline" onToggle={(event) => setOutlineOpen(event.currentTarget.open)}>
        <summary>Outline</summary>
        {outlineOpen && <NoteOutline source={outlineSource} onJump={jumpToHeading} />}
      </details>
      {attachments.notice && <p className="notes-editor-status drive-error" role="status">{attachments.notice}</p>}
      <div ref={hostRef} className="notes-editor-host" data-testid="markdown-editor" data-mode={mode} />
      {attachments.picker && (
        <AttachmentPicker userID={userID} initialQuery={attachments.picker.query}
          error={attachments.pickerError} pending={attachments.picking}
          close={attachments.closePicker} pick={(id) => void attachments.pick(id)} />
      )}
    </div>
  );
}
