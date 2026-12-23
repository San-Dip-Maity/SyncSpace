import { createDocument, type Editor } from "@tiptap/react";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";

// Default field name used by the Tiptap Collaboration extension.
const FRAGMENT_NAME = "default";

function hashText(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  }
  return hash >>> 0;
}

/**
 * Copies stored HTML into a shared document that has never been edited live.
 *
 * Several people can open the document at once and each will run this. The Yjs client ID is
 * derived from the HTML, so they all produce the same operations and Yjs merges them into one copy.
 */
export function seedSharedDocument(ydoc: Y.Doc, editor: Editor, html: string) {
  if (ydoc.getXmlFragment(FRAGMENT_NAME).length > 0) return;

  const seed = new Y.Doc();
  seed.clientID = hashText(html);
  prosemirrorToYXmlFragment(createDocument(html, editor.schema), seed.getXmlFragment(FRAGMENT_NAME));
  Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(seed));
  seed.destroy();
}
