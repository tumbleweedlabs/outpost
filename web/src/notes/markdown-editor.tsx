import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import {
  createMarkdownEditorState,
  createRawExtension,
  createStyledExtension,
  type EditorMode,
} from './editor-buffer';

export interface MarkdownEditorProps {
  /** Changing docKey mounts a fresh single-buffer EditorView (e.g. switching notes or explicit Reload latest). */
  docKey: string;
  initialContent: string;
  mode: EditorMode;
  onChange: (nextContent: string) => void;
  onToggleMode: () => void;
  editorViewRef?: React.MutableRefObject<EditorView | null>;
}

export function MarkdownEditor({
  docKey,
  initialContent,
  mode,
  onChange,
  onToggleMode,
  editorViewRef,
}: MarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const modeCompartmentRef = useRef<Compartment | null>(null);
  const initialModeRef = useRef(mode);
  const initialContentRef = useRef(initialContent);
  const onChangeRef = useRef(onChange);
  const onToggleModeRef = useRef(onToggleMode);

  initialModeRef.current = mode;
  initialContentRef.current = initialContent;
  onChangeRef.current = onChange;
  onToggleModeRef.current = onToggleMode;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const modeCompartment = new Compartment();
    modeCompartmentRef.current = modeCompartment;

    const state = createMarkdownEditorState({
      doc: initialContentRef.current,
      mode: initialModeRef.current,
      modeCompartment,
      onToggleMode: () => onToggleModeRef.current(),
      onDocChange: (nextDoc) => onChangeRef.current(nextDoc),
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
  }, [docKey, editorViewRef]);

  // Single-buffer Compartment reconfiguration: preserves cursor, selection,
  // viewport scroll anchor, undo/redo history, and untouched document bytes.
  useEffect(() => {
    const view = viewRef.current;
    const compartment = modeCompartmentRef.current;
    if (!view || !compartment) return;

    view.dispatch({
      effects: compartment.reconfigure(
        mode === 'styled' ? createStyledExtension() : createRawExtension(),
      ),
    });
  }, [mode]);

  return (
    <div
      ref={hostRef}
      className="notes-editor-host"
      data-testid="markdown-editor"
      data-mode={mode}
    />
  );
}
