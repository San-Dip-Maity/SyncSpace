import { WebSocketServer, WebSocket } from "ws";
import { IncomingMessage } from "http";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { jwtVerify } from "jose";
import prisma from "../lib/db/prisma";
import { getAuthSecret } from "../lib/auth/secret";
import { getDocumentAccess } from "../lib/security/policies";
import { DocumentRole } from "@prisma/client";

const PORT = parseInt(process.env.PORT || process.env.COLLAB_PORT || "3001", 10);
// Messages held per connection while access is being checked.
const MAX_PENDING_MESSAGES = 100;

const messageSync = 0;
const messageAwareness = 1;

interface ClientConnection {
  ws: WebSocket;
  userId: string | null;
  name: string;
  role: DocumentRole;
  isReadOnly: boolean;
  awarenessIds: Set<number>;
}

interface Room {
  docId: string;
  ydoc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clients: Map<WebSocket, ClientConnection>;
  updateBufferCount: number;
}

// Holds promises so that simultaneous first connections share one room.
const rooms = new Map<string, Promise<Room>>();

function getOrCreateRoom(docId: string): Promise<Room> {
  let room = rooms.get(docId);
  if (!room) {
    room = createRoom(docId);
    rooms.set(docId, room);
    room.catch(() => rooms.delete(docId));
  }
  return room;
}

async function createRoom(docId: string): Promise<Room> {
  const ydoc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(ydoc);
  awareness.setLocalState(null);

  // A failed load must reject: an empty room would later be compacted over the stored document.
  const persistedUpdates = await prisma.documentUpdate.findMany({
    where: { documentId: docId },
    orderBy: { createdAt: "asc" },
  });

  if (persistedUpdates.length > 0) {
    Y.transact(
      ydoc,
      () => {
        for (const item of persistedUpdates) {
          Y.applyUpdate(ydoc, new Uint8Array(item.updateBinary));
        }
      },
      "db-hydration"
    );
  }

  const room: Room = {
    docId,
    ydoc,
    awareness,
    clients: new Map(),
    updateBufferCount: 0,
  };

  // Broadcast awareness updates across room
  awareness.on(
    "update",
    ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      const changedClients = added.concat(updated, removed);
      const sender = origin instanceof WebSocket ? room.clients.get(origin) : undefined;
      if (sender) {
        added.concat(updated).forEach((id) => sender.awarenessIds.add(id));
        removed.forEach((id) => sender.awarenessIds.delete(id));
      }

      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, messageAwareness);
      encoding.writeVarUint8Array(
        encoder,
        awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients)
      );
      const message = encoding.toUint8Array(encoder);

      for (const [ws] of room.clients) {
        if (ws !== origin && ws.readyState === WebSocket.OPEN) {
          ws.send(message);
        }
      }
    }
  );

  // Listen to document updates and persist to PostgreSQL
  ydoc.on("update", async (update: Uint8Array, origin: unknown) => {
    // Broadcast to peers
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageSync);
    syncProtocol.writeUpdate(encoder, update);
    const message = encoding.toUint8Array(encoder);

    for (const [ws] of room.clients) {
      if (ws !== origin && ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    }

    if (origin === "db-hydration") return;

    // Persist update durably to database
    try {
      await prisma.documentUpdate.create({
        data: {
          documentId: docId,
          updateBinary: Buffer.from(update),
        },
      });

      room.updateBufferCount += 1;

      // Compaction: If accumulated updates exceed 50, compact into single state vector
      if (room.updateBufferCount > 50) {
        compactRoomUpdates(docId, ydoc).catch(console.error);
        room.updateBufferCount = 0;
      }
    } catch (err) {
      console.error(`[CollabServer] Failed to persist update for doc ${docId}:`, err);
    }
  });

  return room;
}

async function compactRoomUpdates(docId: string, ydoc: Y.Doc) {
  const fullState = Y.encodeStateAsUpdate(ydoc);
  await prisma.$transaction([
    prisma.documentUpdate.deleteMany({ where: { documentId: docId } }),
    prisma.documentUpdate.create({
      data: {
        documentId: docId,
        updateBinary: Buffer.from(fullState),
      },
    }),
  ]);
  console.log(`[CollabServer] Compacted updates for document ${docId}.`);
}

async function authenticateRequest(req: IncomingMessage): Promise<{
  userId: string | null;
  name: string;
  docId: string | null;
  shareToken: string | null;
}> {
  const url = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);
  let docId = url.searchParams.get("docId");
  if (!docId) {
    const parts = url.pathname.split("/").filter(Boolean);
    docId = parts[parts.length - 1] || null;
  }

  let token = url.searchParams.get("token");
  const shareToken = url.searchParams.get("shareToken");

  // Extract from cookies if token is not in query params
  if (!token && req.headers.cookie) {
    const cookies = Object.fromEntries(
      req.headers.cookie.split(";").map((c) => {
        const [k, ...v] = c.trim().split("=");
        return [k, decodeURIComponent(v.join("="))];
      })
    );
    token = cookies["syncspace_session"] || null;
  }

  let userId: string | null = null;
  let name = "Anonymous Guest";

  if (token) {
    const secret = getAuthSecret();
    try {
      const { payload } = await jwtVerify(token, secret);
      if (payload.userId && typeof payload.userId === "string") {
        userId = payload.userId;
        name = (payload.name as string) || "Collaborator";
      }
    } catch {
      // Invalid or expired token: continue as a guest, who still needs a valid share link.
    }
  }

  return { userId, name, docId, shareToken };
}

async function handleConnection(ws: WebSocket, req: IncomingMessage) {
  // Clients send their first sync message as soon as the socket opens, so listen before any await.
  const pending: ArrayBuffer[] = [];
  let handleMessage = (data: ArrayBuffer) => {
    if (pending.length >= MAX_PENDING_MESSAGES) {
      ws.close(1008, "Too many messages before authorization");
      return;
    }
    pending.push(data);
  };
  ws.on("message", (data: ArrayBuffer) => handleMessage(data));
  ws.on("error", (err) => console.error("[CollabServer] Socket error:", err));

  const { userId, name, docId, shareToken } = await authenticateRequest(req);

  if (!docId) {
    ws.close(1008, "Missing document ID");
    return;
  }

  // Authorize document access via domain policies
  const access = await getDocumentAccess(userId, docId, shareToken);
  if (!access.allowed || !access.role) {
    console.warn(`[CollabServer] Access denied to doc ${docId} for user ${userId || "guest"}`);
    ws.close(1008, "Access Denied");
    return;
  }

  const canEdit = access.role === DocumentRole.OWNER || access.role === DocumentRole.EDITOR;
  const room = await getOrCreateRoom(docId);
  if (ws.readyState !== WebSocket.OPEN) return;

  room.clients.set(ws, {
    ws,
    userId,
    name,
    role: access.role,
    isReadOnly: !canEdit,
    awarenessIds: new Set(),
  });

  console.log(`[CollabServer] Client joined room ${docId} (${name}, Role: ${access.role})`);

  // 1. Send initial SyncStep 1
  const syncEncoder = encoding.createEncoder();
  encoding.writeVarUint(syncEncoder, messageSync);
  syncProtocol.writeSyncStep1(syncEncoder, room.ydoc);
  ws.send(encoding.toUint8Array(syncEncoder));

  // 2. Send current awareness states
  const awarenessStates = room.awareness.getStates();
  if (awarenessStates.size > 0) {
    const awarenessEncoder = encoding.createEncoder();
    encoding.writeVarUint(awarenessEncoder, messageAwareness);
    encoding.writeVarUint8Array(
      awarenessEncoder,
      awarenessProtocol.encodeAwarenessUpdate(
        room.awareness,
        Array.from(awarenessStates.keys())
      )
    );
    ws.send(encoding.toUint8Array(awarenessEncoder));
  }

  // Handle incoming messages
  handleMessage = (data: ArrayBuffer) => {
    try {
      const uint8 = new Uint8Array(data);
      const decoder = decoding.createDecoder(uint8);
      const messageType = decoding.readVarUint(decoder);

      switch (messageType) {
        case messageSync: {
          const clientMeta = room.clients.get(ws);
          if (clientMeta?.isReadOnly) {
            // Read-only clients may ask for the document (step 1) but not send changes.
            const isStateRequest =
              decoding.peekVarUint(decoder) === syncProtocol.messageYjsSyncStep1;
            if (!isStateRequest) return;
          }

          const syncEncoder = encoding.createEncoder();
          encoding.writeVarUint(syncEncoder, messageSync);
          syncProtocol.readSyncMessage(decoder, syncEncoder, room.ydoc, ws);

          if (encoding.length(syncEncoder) > 1) {
            ws.send(encoding.toUint8Array(syncEncoder));
          }
          break;
        }

        case messageAwareness: {
          awarenessProtocol.applyAwarenessUpdate(
            room.awareness,
            decoding.readVarUint8Array(decoder),
            ws
          );
          break;
        }
      }
    } catch (err) {
      console.error(`[CollabServer] Error processing message in room ${docId}:`, err);
    }
  };
  pending.splice(0).forEach(handleMessage);

  const handleDisconnect = () => {
    const awarenessIds = room.clients.get(ws)?.awarenessIds ?? new Set<number>();
    room.clients.delete(ws);
    awarenessProtocol.removeAwarenessStates(
      room.awareness,
      Array.from(awarenessIds),
      null
    );
    console.log(`[CollabServer] Client disconnected from ${docId}. Remaining: ${room.clients.size}`);

    // If room is empty, persist any pending state
    if (room.clients.size === 0) {
      setTimeout(() => {
        if (room.clients.size === 0) {
          compactRoomUpdates(docId, room.ydoc).catch(console.error);
        }
      }, 5000);
    }
  };

  // "close" always follows "error", so one handler covers both.
  ws.on("close", handleDisconnect);
}

export function setupCollabServer(wss: WebSocketServer): WebSocketServer {
  getAuthSecret(); // Refuse to start without a private signing key.

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    handleConnection(ws, req).catch((err) => {
      console.error("[CollabServer] Failed to open document:", err);
      ws.close(1011, "Could not open document");
    });
  });

  return wss;
}

// Standalone execution for npm run collab:server
if (process.argv[1]?.includes("collab-server") || process.env.STANDALONE_COLLAB === "true") {
  const wss = new WebSocketServer({ port: PORT });
  setupCollabServer(wss);
  console.log(`[CollabServer] Standalone Yjs WebSocket Server running on port ${PORT}`);
}
