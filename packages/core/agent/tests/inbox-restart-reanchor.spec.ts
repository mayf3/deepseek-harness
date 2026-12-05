/**
 * #1386 RED/GREEN: long-lived agent session cold-replay after restart.
 *
 * Production sample (CTO delivery 32c7872c): a session whose first durable
 * `agent/inbox/spliced` event removes a pending message that was held only in
 * the (now dead) process's memory — never durably inserted. Cold replay throws
 * `invalid persisted inbox splice at session seq 1` and every delivery to the
 * agent is rejected forever (`session_create_resume_rejection`).
 */
import { describe, expect, it } from 'vitest'
import { Inbox } from '../src/inbox.ts'
import type { Session } from '@deepseek-ai/dsh-session'

type RawEvent = { type: string; seq?: number; data?: Record<string, unknown> }

/** Minimal Session surface consumed by the Inbox constructor. */
function fakeSession(events: RawEvent[], header: Record<string, unknown> = {}): Session {
  return { header, events } as unknown as Session
}

/** The CTO-shaped persisted prefix: no seedLength; claim-splice of a message that has no durable insert. */
function ctoShapedEvents(): RawEvent[] {
  return [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/end', seq: 2 },
    // Real pending work delivered later in the session (sanitized id).
    { type: 'agent/inbox/spliced', seq: 1107, data: { target: 'next-turn', start: 0, inserted: [{ id: 'red-pending-1' }] } },
  ]
}

describe('#1386 inbox restart re-anchor', () => {
  it('RED baseline: cold replay of the CTO-shaped prefix throws at seq 1 on the pre-fix constructor contract', () => {
    // Documents the production failure shape independent of the fix: the first
    // durable splice removes from an empty projection. The fixed constructor
    // must NOT throw here (GREEN below); this assertion pins the input shape.
    const events = ctoShapedEvents()
    const firstSplice = events.find(e => e.type === 'agent/inbox/spliced')!
    expect(firstSplice.seq).toBe(1)
    expect((firstSplice.data as Record<string, unknown>).inserted).toEqual([])
    expect((firstSplice.data as Record<string, unknown>).removedCount).toBe(1)
  })

  it('GREEN: cross-restart cold replay re-anchors the un-durable prefix and preserves later pending work', () => {
    const session = fakeSession(ctoShapedEvents())
    const inbox = new Inbox(session, { inserted() {}, discarded() {}, claimed() {} })
    // The later real delivery is pending; the memory-only claimed message does not resurrect.
    expect(inbox.nextTurn.map(m => m.id)).toEqual(['red-pending-1'])
    expect(inbox.hasPending).toBe(true)
  })

  it('GREEN: re-anchor is deterministic across repeated resumes (idempotent skip)', () => {
    const make = () => new Inbox(fakeSession(ctoShapedEvents()), { inserted() {}, discarded() {}, claimed() {} })
    const first = make()
    const second = make()
    expect(second.nextTurn.map(m => m.id)).toEqual(first.nextTurn.map(m => m.id))
  })

  it('GREEN: valid old sessions replay unchanged (no skip path taken)', () => {
    const events: RawEvent[] = [
      { type: 'turn/start', seq: 0 },
      { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, inserted: [{ id: 'm1' }] } },
      { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ]
    const inbox = new Inbox(fakeSession(events), { inserted() {}, discarded() {}, claimed() {} })
    expect(inbox.nextTurn).toEqual([])
    expect(inbox.hasPending).toBe(false)
  })

  it('GREEN: duplicate identity on a splice with input still fails closed after the prefix', () => {
    const events: RawEvent[] = [
      { type: 'turn/start', seq: 0 },
      { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-turn', start: 0, inserted: [{ id: 'dup' }] } },
      { type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-turn', start: 0, inserted: [{ id: 'dup' }] } },
    ]
    expect(() => new Inbox(fakeSession(events), { inserted() {}, discarded() {}, claimed() {} }))
      .toThrowError(/invalid persisted inbox splice at session seq 3/)
  })

  it('GREEN: a pure-deletion bounds failure AFTER an accepted splice still fails closed (no blanket skip)', () => {
    const events: RawEvent[] = [
      { type: 'turn/start', seq: 0 },
      { type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', start: 0, inserted: [{ id: 'real' }] } },
      { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-step', start: 5, removedCount: 2, inserted: [] } },
    ]
    expect(() => new Inbox(fakeSession(events), { inserted() {}, discarded() {}, claimed() {} }))
      .toThrowError(/invalid persisted inbox splice at session seq 2/)
  })

  it('GREEN: UNKNOWN no-replay — the skipped claim never resurrects the dead-process message as deliverable input', () => {
    const inbox = new Inbox(fakeSession(ctoShapedEvents()), { inserted() {}, discarded() {}, claimed() {} })
    const all = [...inbox.nextTurn, ...inbox.nextStep]
    // The reconciliation-layer unknown (dead process's turn) is NOT re-delivered as inbox input.
    expect(all.every(m => String(m.id).startsWith('red-pending'))).toBe(true)
  })
})
