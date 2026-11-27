import type { Server, Socket } from 'socket.io'
import {
  type ClientToServerEvents,
  type InterServerEvents,
  type PresenceUser,
  type ServerToClientEvents,
  type SocketData,
} from '@caderno/shared'
import { logger } from './logger'
import { tracer } from './tracing'
import { metrics } from './health'
import { RoomStore, type Room } from './store'

export type IoServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>

export type IoClient = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>

// Room ids come straight from a URL segment, so cap them before they become a
// Map key: an unbounded id lets a malicious URL bloat the in-memory room map.
const MAX_ROOM_ID_LENGTH = 200

// Presence names are rendered by every participant, so they are bounded too.
const MAX_NAME_LENGTH = 80

export function roster(room: Room): PresenceUser[] {
  // Stable join order so the avatar list does not jump around as people arrive.
  return [...room.users.values()].sort((a, b) => a.joinedAt - b.joinedAt)
}

/**
 * Validate what a client sent as `user`.
 *
 * Socket payloads are untyped at runtime, and presence fields are forwarded to
 * every other client's render tree: `Presence.tsx` calls `user.name.charAt(0)`. A
 * join with `name: 42` therefore threw inside the render of every participant and
 * unmounted the room for all of them — one client's malformed frame breaking
 * everyone else's session.
 */
function readPresenceUser(raw: unknown): PresenceUser | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>

  const clientId = candidate.clientId
  const name = candidate.name
  const color = candidate.color
  if (typeof clientId !== 'string' || clientId.trim() === '') return null
  if (clientId.length > MAX_ROOM_ID_LENGTH) return null
  if (typeof name !== 'string' || name.trim() === '') return null
  if (name.length > MAX_NAME_LENGTH) return null
  // `color` is rendered as a style value, so it must be a string too.
  if (typeof color !== 'string' || color.length > MAX_NAME_LENGTH) return null

  return {
    clientId,
    name,
    color,
    cursor: null,
    typing: false,
    joinedAt: Date.now(),
  }
}

/** Leave whatever room this socket was in, if any. */
function leaveCurrentRoom(io: IoServer, socket: IoClient, store: RoomStore): void {
  const { roomId, user } = socket.data
  if (!roomId || !user) return

  const room = store.get(roomId)
  socket.data.roomId = undefined
  socket.data.user = undefined
  if (!room) return

  // The roster is keyed by the socket, so leave by the socket.
  store.leave(room, socket.id)
  metrics.rooms.set(store.size())
  socket.leave(roomId)
  io.to(roomId).emit('presence:update', roster(room))
  logger.info({ roomId, clientId: socket.id, name: user.name }, 'client left room')
}

/**
 * Ephemeral presence: join/leave/cursor/typing. Presence never touches the doc
 * version — a cursor moving is not an edit. All state is in-memory per room.
 */
export function registerPresence(io: IoServer, socket: IoClient, store: RoomStore): void {
  socket.on('room:join', (rawRoomId, rawUser) => {
    if (typeof rawRoomId !== 'string') return
    const roomId = rawRoomId.trim().slice(0, MAX_ROOM_ID_LENGTH)
    if (roomId === '') return

    const claimed = readPresenceUser(rawUser)
    // The roster entry is keyed by the socket, and reports the socket id as its
    // `clientId`. The id a client sends is its *browser* identity, deliberately
    // shared across tabs (it lives in localStorage), so trusting it as the room
    // key collapsed two tabs of one browser into a single member — they could not
    // see each other's edits — and let a second connection claiming the same id
    // evict the first. A socket id is unique per connection by construction.
    const self = claimed && { ...claimed, clientId: socket.id }
    if (!self) {
      logger.warn({ roomId }, 'room:join rejected: malformed presence identity')
      return
    }

    // Joining a second room without leaving the first used to strand the socket
    // in the old one: the user stayed in that room's Map forever, and because a
    // room is only dropped when its Map empties, the old room was retained for
    // the life of the process. `disconnect` only knew about the last room, so a
    // client could accumulate one ghost room per join, each holding arbitrary
    // client strings.
    leaveCurrentRoom(io, socket, store)

    const room = store.getOrCreate(roomId)
    socket.data.roomId = roomId
    socket.data.user = self
    room.users.set(socket.id, self)
    void socket.join(roomId)
    metrics.rooms.set(store.size())

    // The newcomer gets the authoritative doc and full roster; the room learns
    // about the newcomer. Order matters: snapshot first so the editor has text
    // to show before presence arrives.
    socket.emit('doc:snapshot', room.doc)
    socket.emit('presence:update', roster(room))
    socket.to(roomId).emit('presence:update', roster(room))

    logger.info({ roomId, clientId: self.clientId, name: self.name }, 'client joined room')
  })

  socket.on('presence:cursor', (offset) => {
    const { roomId, user } = socket.data
    if (!roomId || !user) return
    // The roster ships this value to `Room.tsx`, which treats it as a number.
    if (typeof offset !== 'number' || !Number.isFinite(offset)) return
    const room = store.get(roomId)
    const self = room?.users.get(socket.id)
    if (!room || !self) return
    self.cursor = offset
    socket.to(roomId).emit('presence:cursor', self.clientId, offset)
  })

  socket.on('presence:typing', (typing) => {
    const { roomId, user } = socket.data
    if (!roomId || !user) return
    if (typeof typing !== 'boolean') return
    const room = store.get(roomId)
    const self = room?.users.get(socket.id)
    if (!room || !self) return
    self.typing = typing
    socket.to(roomId).emit('presence:typing', self.clientId, typing)
  })

  socket.on('disconnect', () => {
    const { roomId } = socket.data
    if (!roomId) return

    const span = tracer.startSpan('presence.leave', {
      attributes: { 'room.id': roomId },
    })
    leaveCurrentRoom(io, socket, store)
    span.end()
  })
}
