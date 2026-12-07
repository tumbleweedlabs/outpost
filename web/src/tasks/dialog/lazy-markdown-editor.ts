import { lazy } from 'react';

export const DialogMarkdownEditor = lazy(() =>
  import('../../notes/markdown-editor').then((module) => ({ default: module.MarkdownEditor })),
);
