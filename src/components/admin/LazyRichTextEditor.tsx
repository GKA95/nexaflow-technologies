import React from 'react';
import { RichTextEditor, type RichTextEditorProps } from './RichTextEditor';

export function LazyRichTextEditor(props: RichTextEditorProps) {
  return <RichTextEditor {...props} />;
}
