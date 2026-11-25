import { applyPatch, type DocPatch } from '@caderno/shared'
import { logger } from './logger'
import { tracer } from './tracing'
import { metrics } from './health'
import { RoomStore } from './store'
import type { IoClient, IoServer } from './presence'

/**
 * Server-authoritative document sync. The client sends a full-content patch
 * tagged with the version it based the edit on. Accepted → bump + ack sender +
 * broadcast to the room. Stale → reject with the authoritative doc, so the
 * client can resync. `applyPatch` lives in @caderno/shared and is the single
 * implementation of the rule — unit-tested there, exercised here.
 *
 * `_io` is unused by design (broadcasts go through `socket.to(roomId)`); the
 * underscore documents that while keeping the register* signatures uniform.
 */
// A patch carries the whole document, so its size is the document's size. The
// engine.io frame default is 1 MB and every accepted patch is rebroadcast to
// every member, so the cap is enforced here rather than left to the transport.
const MAX_PATCH_CHARS = 200_000

/**
 * Validate a raw `doc:patch` payload.
 *
 * Socket payloads are untyped at runtime. `doc:patch null` used to reach
 * `patch.clientId` and throw a TypeError inside the listener; the process only
 * survived because `main.ts` installs a blanket `uncaughtException` handler.
 */
function readPatch(raw: unknown): DocPatch | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>

  const { op, baseVersion, content, clientId } = candidate
  // v1 has exactly one operation; anything else is not a patch this server knows.
  if (op !== 'replace') return null
  if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
    return null
  }
  if (typeof content !== 'string' || content.length > MAX_PATCH_CHARS) return null
  if (typeof clientId !== 'string' || clientId === '') return null

  return { op, baseVersion, content, clientId }
}

export function registerSync(_io: IoServer, socket: IoClient, store: RoomStore): void {
  socket.on('doc:patch', (rawPatch) => {
    const { roomId, user } = socket.data
    if (!roomId || !user) return
    const room = store.get(roomId)
    if (!room) return

    const patch = readPatch(rawPatch)
    if (!patch) {
      metrics.patchesRejected.inc()
      logger.warn({ roomId }, 'doc:patch rejected: malformed payload')
      return
    }

    const span = tracer.startSpan('doc.patch', {
      attributes: {
        'room.id': roomId,
        'client.id': patch.clientId,
        'patch.baseVersion': patch.baseVersion,
        'patch.length': patch.content.length,
      },
    })

    const outcome = applyPatch(room.doc, patch)
    if (outcome.ok) {
      room.doc = outcome.doc
      metrics.patchesAccepted.inc()
      logger.info(
        {
          roomId,
          clientId: patch.clientId,
          baseVersion: patch.baseVersion,
          version: outcome.doc.version,
        },
        'patch accepted',
      )
      socket.emit('doc:ack', { version: outcome.doc.version, clientId: patch.clientId })
      socket.to(roomId).emit('doc:change', patch, outcome.doc.version)
    } else {
      metrics.patchesRejected.inc()
      logger.warn(
        {
          roomId,
          clientId: patch.clientId,
          baseVersion: patch.baseVersion,
          serverVersion: room.doc.version,
        },
        'patch rejected (stale)',
      )
      socket.emit('doc:reject', {
        clientBaseVersion: patch.baseVersion,
        server: room.doc,
        clientId: patch.clientId,
      })
    }

    span.end()
  })
}
