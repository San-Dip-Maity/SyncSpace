// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import * as Y from "yjs";
import { seedSharedDocument } from "@/components/editor/seed-shared-document";

const HTML = "<h1>Plan</h1><p>Stored <strong>text</strong></p>";
const editor = new Editor({ extensions: [StarterKit] });
const contentOf = (doc: Y.Doc) => doc.getXmlFragment("default").toString();

describe("seedSharedDocument", () => {
  it("copies stored HTML into an empty shared document", () => {
    const doc = new Y.Doc();
    seedSharedDocument(doc, editor, HTML);
    expect(contentOf(doc)).toContain("Plan");
    expect(contentOf(doc)).toContain("Stored");
  });

  it("does not duplicate content when two people open the document together", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    seedSharedDocument(a, editor, HTML);
    seedSharedDocument(b, editor, HTML);
    const single = contentOf(a);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(contentOf(a)).toBe(single);
    expect(contentOf(b)).toBe(single);
  });

  it("leaves a document that already has live content alone", () => {
    const doc = new Y.Doc();
    seedSharedDocument(doc, editor, "<p>Live edit</p>");
    seedSharedDocument(doc, editor, HTML);
    expect(contentOf(doc)).not.toContain("Plan");
  });
});
