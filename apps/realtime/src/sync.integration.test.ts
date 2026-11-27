import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import request from 'supertest'
import { io as createClient, type Socket } from 'socket.io-client'
import type { AddressInfo } from 'node:net'
import type {
  ClientToServerEvents,
  JoinPayload,
  PresenceUser,
  ServerToClientEvents,
} from '@caderno/shared'
import { createCadernoServer, type CadernoServer } from './server'

type TestClient = Socket<ServerToClientEvents, ClientToServerEvents>

let srv: CadernoServer
let baseUrl: string

/** Resolve with the payload of a single-argument event. */
function waitFor<T>(socket: TestClient, event: keyof ServerToClientEvents): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for "${event}"`)),
      2000,
    )
    socket.once(event as never, ((payload: T) => {
      clearTimeout(timer)
      resolve(payload)
    }) as never)
  })
}

/** Resolve with the second argument of `doc:change` — the new document version. */
function waitForDocChangeVersion(socket: TestClient): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for doc:change')), 2000)
    socket.once('doc:change', ((_patch: unknown, version: number) => {
      clearTimeout(timer)
      resolve(version)
    }) as never)
  })
}

/** Resolve with both arguments of `presence:cursor`. */
function waitForPresenceCursor(
  socket: TestClient,
): Promise<{ clientId: string; offset: number }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for presence:cursor')), 2000)
    socket.once('presence:cursor', ((clientId: string, offset: number) => {
      clearTimeout(timer)
      resolve({ clientId, offset })
    }) as never)
  })
}

/** Resolve once the roster the client sees has at least `want` members. */
function waitUntilRoster(client: TestClient, want: number, timeout = 2500): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`roster never reached ${want} members`)),
      timeout,
    )
    const check = (users: PresenceUser[]) => {
      if (users.length >= want) {
        clearTimeout(timer)
        client.off('presence:update', check)
        resolve()
      }
    }
    client.on('presence:update', check)
  })
}

function connect(): Promise<TestClient> {
  const client = createClient(baseUrl, { transports: ['websocket'] })
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client))
    client.once('connect_error', reject)
  })
}

async function join(client: TestClient, roomId: string, user: JoinPayload): Promise<void> {
  const snapshot = waitFor(client, 'doc:snapshot')
  client.emit('room:join', roomId, user)
  await snapshot
}

beforeAll(async () => {
  srv = createCadernoServer()
  await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = srv.httpServer.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => srv.httpServer.close(() => resolve()))
  await new Promise<void>((resolve) => srv.io.close(() => resolve()))
})

describe('document sync over the wire', () => {
  it('joins a room, sees presence, edits converge, and stale patches are rejected', async () => {
    const alice = await connect()
    const bob = await connect()
    try {
      // Each member eventually sees the other. Attach the roster watchers
      // before Bob joins, otherwise Alice's "2 members" event can fire during
      // the join and be missed.
      await join(alice, 'integration-room', { clientId: 'alice', name: 'Alice', color: '#e53e3e' })
      const aliceSeesBob = waitUntilRoster(alice, 2)
      const bobSeesAlice = waitUntilRoster(bob, 2)
      await join(bob, 'integration-room', { clientId: 'bob', name: 'Bob', color: '#3182ce' })
      await Promise.all([aliceSeesBob, bobSeesAlice])

      // Alice edits from the initial version → ack + broadcast.
      const ackAlice = waitFor<{ version: number }>(alice, 'doc:ack')
      const bobChangeVersion = waitForDocChangeVersion(bob)
      alice.emit('doc:patch', {
        op: 'replace',
        baseVersion: 0,
        content: 'hello from alice',
        clientId: 'alice',
      })
      await expect(ackAlice).resolves.toEqual({ version: 1, clientId: 'alice' })
      await expect(bobChangeVersion).resolves.toBe(1)

      // Bob's edit is based on version 0, now stale → rejected with the
      // authoritative doc so he can resync.
      const rejectBob = waitFor<{ clientBaseVersion: number; server: { version: number } }>(
        bob,
        'doc:reject',
      )
      bob.emit('doc:patch', {
        op: 'replace',
        baseVersion: 0,
        content: 'bob was typing on a stale copy',
        clientId: 'bob',
      })
      const rejection = await rejectBob
      expect(rejection.clientBaseVersion).toBe(0)
      expect(rejection.server).toMatchObject({ version: 1, content: 'hello from alice' })

      // Bob resyncs onto version 1 and lands his edit.
      const ackBob = waitFor<{ version: number }>(bob, 'doc:ack')
      bob.emit('doc:patch', {
        op: 'replace',
        baseVersion: 1,
        content: 'hello from alice, then bob',
        clientId: 'bob',
      })
      await expect(ackBob).resolves.toEqual({ version: 2, clientId: 'bob' })

      // A cursor move reaches the other member without touching versions.
      const aliceCursor = waitForPresenceCursor(alice)
      bob.emit('presence:cursor', 7)
      // A cursor event identifies the sender by its socket, not by the browser
      // id it supplied: two tabs of one browser share that id and would
      // otherwise be indistinguishable here.
      const cursor = await aliceCursor
      expect(cursor.offset).toBe(7)
      expect(cursor.clientId).toBeTruthy()
      expect(cursor.clientId).not.toBe('bob')
    } finally {
      alice.disconnect()
      bob.disconnect()
    }
  })

  it('exposes health, readiness and metrics endpoints', async () => {
    await request(srv.app).get('/healthz').expect(200)
    await request(srv.app).get('/readyz').expect(200)

    const res = await request(srv.app).get('/metrics').expect(200)
    expect(res.text).toContain('caderno_doc_patches_accepted_total')
    expect(res.text).toContain('caderno_socket_connections')
  })
})

describe('presence lifecycle', () => {
  it('leaves the previous room when a socket joins another', async () => {
    // `room:join` used to overwrite `socket.data.roomId` without leaving the old
    // room, so the user stayed in the previous room's Map forever. A room is
    // only dropped when its Map empties, so every join stranded a ghost user and
    // the room behind it for the life of the process — reachable by any client,
    // and `disconnect` only knew about the last room.
    const client = await connect()
    try {
      await join(client, 'room-one', { clientId: 'wanderer', name: 'W', color: '#333' })
      await join(client, 'room-two', { clientId: 'wanderer', name: 'W', color: '#333' })

      // Only the room the socket is actually in should hold the user.
      expect(srv.store.get('room-one')).toBeUndefined()
      expect(srv.store.get('room-two')?.users.size).toBe(1)
    } finally {
      client.disconnect()
    }
  })

  it('drops a room once its last member disconnects', async () => {
    const client = await connect()
    await join(client, 'transient-room', { clientId: 'solo', name: 'S', color: '#333' })
    expect(srv.store.get('transient-room')?.users.size).toBe(1)

    client.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(srv.store.get('transient-room')).toBeUndefined()
  })

  it('ignores a join whose presence fields are not strings', async () => {
    // Presence is forwarded to every participant's render tree, where the name is
    // read with `charAt`. A non-string used to be stored and broadcast, breaking
    // the room for everyone rather than just the sender.
    const honest = await connect()
    const malformed = await connect()
    try {
      await join(honest, 'strict-room', { clientId: 'ok', name: 'Ok', color: '#333' })

      malformed.emit('room:join', 'strict-room', {
        clientId: 'bad',
        name: 42,
        color: '#000',
      } as never)

      await new Promise((resolve) => setTimeout(resolve, 150))

      // Only the well-formed member is present.
      expect(srv.store.get('strict-room')?.users.size).toBe(1)
      expect(srv.store.get('strict-room')?.users.has('bad')).toBe(false)
    } finally {
      honest.disconnect()
      malformed.disconnect()
    }
  })

  it('survives a malformed doc:patch without dropping the room', async () => {
    // `doc:patch null` threw a TypeError inside the listener; the process only
    // survived because main.ts installs a blanket uncaughtException handler.
    const client = await connect()
    try {
      await join(client, 'patch-room', { clientId: 'p', name: 'P', color: '#333' })

      client.emit('doc:patch', null as never)
      client.emit('doc:patch', { op: 'replace' } as never)
      client.emit('doc:patch', { op: 'remove', baseVersion: 0, content: 'x', clientId: 'p' } as never)

      await new Promise((resolve) => setTimeout(resolve, 150))

      // Still connected, room intact, document untouched.
      expect(client.connected).toBe(true)
      expect(srv.store.get('patch-room')?.doc).toMatchObject({ version: 0 })

      // And a well-formed patch still works afterwards.
      const ack = waitFor<{ version: number }>(client, 'doc:ack')
      client.emit('doc:patch', { op: 'replace', baseVersion: 0, content: 'ok', clientId: 'p' })
      await expect(ack).resolves.toEqual({ version: 1, clientId: 'p' })
    } finally {
      client.disconnect()
    }
  })
})


describe('two tabs of one browser', () => {
  it('are two distinct members, not one', async () => {
    // A browser keeps its identity in localStorage, so every tab sends the same
    // `clientId`. The roster used to be keyed by that value, so a second tab
    // replaced the first: the room showed one avatar and the tabs could not see
    // each other's cursor or typing state.
    const claimed = { clientId: 'same-browser', name: 'Ari', color: '#e11d48' }
    const tabA = await connect()
    const tabB = await connect()
    try {
      await join(tabA, 'two-tabs', claimed)
      await join(tabB, 'two-tabs', claimed)

      const room = srv.store.get('two-tabs')
      expect(room?.users.size).toBe(2)
    } finally {
      tabA.disconnect()
      tabB.disconnect()
    }
  })

  it('closing one tab does not remove the other', async () => {
    // The eviction half of the same bug: with one roster key, the second tab's
    // disconnect deleted the entry the first tab was still using, and the room
    // was dropped while a live socket was still in it.
    const claimed = { clientId: 'same-browser', name: 'Ari', color: '#e11d48' }
    const tabA = await connect()
    const tabB = await connect()

    await join(tabA, 'evict-room', claimed)
    await join(tabB, 'evict-room', claimed)

    tabB.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(srv.store.get('evict-room')?.users.size).toBe(1)
    tabA.disconnect()
  })
})
