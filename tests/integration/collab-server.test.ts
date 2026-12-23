import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "net";
import { SignJWT } from "jose";
import { WebSocket, WebSocketServer } from "ws";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { DocumentRole, WorkspaceRole } from "@prisma/client";
import prisma from "@/lib/db/prisma";
import { setupCollabServer } from "@/server/collab-server";

const SEED_TEXT = "Seeded content";
// Published in this repository's history, so it must never be accepted.
const PUBLISHED_SECRET = "syncspace-super-secure-local-dev-jwt-secret-key-32-chars-long";

async function tokenFor(userId: string, secret = process.env.AUTH_SECRET ?? "") {
  return new SignJWT({ userId, email: "collab@syncspace.test", name: "Collab Tester" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(secret));
}

async function waitFor(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

describe("Collaboration server", () => {
  let wss: WebSocketServer;
  let url: string;
  let workspaceId: string;
  let docId: string;
  const users: Record<"owner" | "editor" | "commenter" | "viewer", string> = {
    owner: "",
    editor: "",
    commenter: "",
    viewer: "",
  };
  const open: WebsocketProvider[] = [];

  async function connect(userId: string) {
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(url, docId, doc, {
      params: { token: await tokenFor(userId) },
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      disableBc: true,
    });
    open.push(provider);
    return { doc, provider, text: doc.getText("test") };
  }

  beforeAll(async () => {
    const stamp = Date.now();
    for (const role of Object.keys(users) as (keyof typeof users)[]) {
      const user = await prisma.user.create({
        data: { email: `collab-${role}-${stamp}@syncspace.test`, name: role, passwordHash: "unused" },
      });
      users[role] = user.id;
    }

    const workspace = await prisma.workspace.create({
      data: {
        name: "Collab Test",
        slug: `collab-test-${stamp}`,
        members: { create: { userId: users.owner, role: WorkspaceRole.OWNER } },
      },
    });
    workspaceId = workspace.id;

    const document = await prisma.document.create({
      data: {
        title: "Collab Test",
        workspaceId,
        createdById: users.owner,
        permissions: {
          create: [
            { userId: users.editor, role: DocumentRole.EDITOR },
            { userId: users.commenter, role: DocumentRole.COMMENTER },
            { userId: users.viewer, role: DocumentRole.VIEWER },
          ],
        },
      },
    });
    docId = document.id;

    const seed = new Y.Doc();
    seed.getText("test").insert(0, SEED_TEXT);
    await prisma.documentUpdate.create({
      data: { documentId: docId, updateBinary: Buffer.from(Y.encodeStateAsUpdate(seed)) },
    });

    wss = new WebSocketServer({ port: 0 });
    setupCollabServer(wss);
    url = `ws://localhost:${(wss.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    open.forEach((provider) => provider.destroy());
    wss?.clients.forEach((client) => client.terminate());
    await new Promise((resolve) => (wss ? wss.close(resolve) : resolve(null)));
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).filter(Boolean) } } });
    await prisma.$disconnect();
  });

  it("rejects a token signed with a secret published in the repository", async () => {
    const token = await tokenFor(users.owner, PUBLISHED_SECRET);
    const ws = new WebSocket(`${url}/${docId}?token=${token}`);
    const outcome = await new Promise<number | "admitted">((resolve) => {
      ws.on("close", (code) => resolve(code));
      ws.on("message", () => resolve("admitted"));
    });
    ws.terminate();
    expect(outcome).toBe(1008);
  });

  it("sends stored content to an editor and relays edits to a peer", async () => {
    const editor = await connect(users.editor);
    const owner = await connect(users.owner);
    expect(await waitFor(() => editor.text.toString() === SEED_TEXT)).toBe(true);
    expect(await waitFor(() => owner.text.toString() === SEED_TEXT)).toBe(true);

    editor.text.insert(0, "Edited: ");
    expect(await waitFor(() => owner.text.toString() === `Edited: ${SEED_TEXT}`)).toBe(true);
  });

  it.each(["viewer", "commenter"] as const)("lets a %s read but not edit", async (role) => {
    const owner = await connect(users.owner);
    const reader = await connect(users[role]);
    expect(await waitFor(() => owner.text.toString().includes(SEED_TEXT))).toBe(true);
    expect(await waitFor(() => reader.text.toString().includes(SEED_TEXT))).toBe(true);

    reader.text.insert(0, `written by ${role} `);
    expect(await waitFor(() => owner.text.toString().includes(`written by ${role}`), 700)).toBe(false);
  });

  it("removes a collaborator's cursor as soon as they disconnect", async () => {
    const owner = await connect(users.owner);
    const editor = await connect(users.editor);
    editor.provider.awareness.setLocalStateField("user", { name: "Leaving" });
    const editorId = editor.doc.clientID;
    expect(await waitFor(() => owner.provider.awareness.getStates().has(editorId))).toBe(true);

    // Drop the connection without the client announcing that it is leaving.
    (editor.provider.ws as unknown as WebSocket).terminate();
    editor.provider.shouldConnect = false;
    expect(await waitFor(() => !owner.provider.awareness.getStates().has(editorId))).toBe(true);
  });
});
