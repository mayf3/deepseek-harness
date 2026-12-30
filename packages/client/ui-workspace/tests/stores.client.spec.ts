// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkspaceViewStore } from '../src/client/stores.ts'

const V6 = 'dsh.workspace.view.v6'
const V7 = 'dsh.workspace.view.v7'

afterEach(() => { localStorage.clear() })

describe('workspace view v6→v7 migration', () => {
  it('keeps the first valid legacy tag as the exclusive group and preserves view state', () => {
    localStorage.setItem(V6, JSON.stringify({
      groupBy: 'tag',
      orderBy: 'manual',
      unreadOnly: true,
      groupExpansion: { alpha: true, 'tag:前端': true, 'tag:\u0000untagged': false },
      sessionOrderByAccount: { alpha: ['a'], __flat_session_order__: ['b', 'a'] },
      sessionUpdatedAtByAccount: { alpha: { a: 42 } },
      sessionMeta: {
        a: { tags: ['  ', '前端', '紧急'], parent: 'root', unread: true },
        b: { tags: ['\u0000', '后端'] },
      },
      knownTags: ['前端', '前端', ' 后端 '],
    }))
    const store = createWorkspaceViewStore().create()
    const state = store.getSnapshot()
    expect(state.groupBy).toBe('group')
    expect(state.orderBy).toBe('manual')
    expect(state.unreadOnly).toBe(true)
    expect(state.runningOnly).toBe(false)
    expect(state.sessionMeta.a).toEqual({ group: '前端', parent: 'root', unread: true })
    expect(state.sessionMeta.b).toEqual({ group: '后端' })
    expect(state.knownGroups).toEqual(['前端', '后端'])
    expect(state.groupExpansion).toEqual({ alpha: true, 'group:前端': true, 'group:\u0000unassigned': false })
    expect(state.sessionOrderByAccount.alpha).toEqual(['a'])
    expect(state.sessionUpdatedAtByAccount.alpha).toEqual({ a: 42 })
    expect(JSON.parse(localStorage.getItem(V7) ?? 'null')).toMatchObject({ groupBy: 'group' })
  })

  it('never overwrites an existing v7 state', () => {
    localStorage.setItem(V6, JSON.stringify({ groupBy: 'tag', sessionMeta: { a: { tags: ['旧'] } } }))
    localStorage.setItem(V7, JSON.stringify({
      groupBy: 'flat', orderBy: 'updated', unreadOnly: false,
      groupExpansion: {}, sessionOrderByAccount: {}, sessionUpdatedAtByAccount: {},
      sessionMeta: { a: { group: '新' } }, knownGroups: ['新'],
    }))
    const state = createWorkspaceViewStore().create().getSnapshot()
    expect(state.groupBy).toBe('flat')
    expect(state.runningOnly).toBe(false)
    expect(state.sessionMeta.a?.group).toBe('新')
  })

  it('falls back to v7 defaults when legacy JSON is invalid', () => {
    localStorage.setItem(V6, '{bad json')
    const state = createWorkspaceViewStore().create().getSnapshot()
    expect(state.groupBy).toBe('workspace')
    expect(state.runningOnly).toBe(false)
    expect(state.sessionMeta).toEqual({})
    expect(state.knownGroups).toEqual([])
  })

  it('migrates a flat partial state and ignores invalid order and metadata entries', () => {
    localStorage.setItem(V6, JSON.stringify({
      groupBy: 'flat', groupExpansion: { 'tag: ': true, bad: 1, keep: false },
      sessionOrderByAccount: { broken: 8, keep: ['a', null] },
      sessionUpdatedAtByAccount: { broken: [], keep: { a: 12, b: false } },
      sessionMeta: { missing: null, a: { parent: 'root' }, b: { tags: [0] } },
    }))
    const state = createWorkspaceViewStore().create().getSnapshot()
    expect(state).toMatchObject({ groupBy: 'flat', orderBy: 'updated', knownGroups: [] })
    expect(state.sessionMeta).toEqual({ a: { parent: 'root' }, b: {} })
    expect(state.groupExpansion).toEqual({ keep: false })
    expect(state.sessionOrderByAccount).toEqual({ keep: ['a'] })
    expect(state.sessionUpdatedAtByAccount).toEqual({ keep: { a: 12 } })
  })

  it.each([null, {}, { groupBy: 'other', knownTags: 0 }])('does not invent data from %j', (value) => {
    localStorage.setItem(V6, JSON.stringify(value))
    const state = createWorkspaceViewStore().create().getSnapshot()
    expect(state).toMatchObject({
      groupBy: 'workspace', groupExpansion: {}, sessionMeta: {},
      sessionUpdatedAtByAccount: {}, sessionOrderByAccount: {}, knownGroups: [],
    })
  })

  it('clears absent fields and deletes just the selected group while keeping other metadata', () => {
    const store = createWorkspaceViewStore().create()
    const a = store.actions
    a.setSessionParent('p', undefined)
    a.setSessionGroup('q', undefined)
    a.addKnownGroup(' ')
    a.addKnownGroup('one')
    a.addKnownGroup(' one ')
    a.addKnownGroup('two')
    a.setSessionUnread('x', true)
    a.setSessionGroup('x', 'one')
    a.setSessionGroup('y', 'two')
    a.removeGroup(' ')
    expect(store.getSnapshot().knownGroups).toEqual(['one', 'two'])
    a.removeGroup('one')
    expect(store.getSnapshot().knownGroups).toEqual(['two'])
    expect(store.getSnapshot().sessionMeta).toEqual({ p: {}, q: {}, x: { unread: true }, y: { group: 'two' } })
  })
})

describe('workspace view filter persistence', () => {
  it('normalizes missing and conflicting v7 filter fields', () => {
    localStorage.setItem(V7, JSON.stringify({
      groupBy: 'flat', orderBy: 'updated', unreadOnly: true,
      groupExpansion: {}, sessionOrderByAccount: {}, sessionUpdatedAtByAccount: {},
      sessionMeta: {}, knownGroups: [],
    }))
    expect(createWorkspaceViewStore().create().getSnapshot()).toMatchObject({
      unreadOnly: true, runningOnly: false,
    })

    localStorage.setItem(V7, JSON.stringify({
      groupBy: 'flat', orderBy: 'updated', unreadOnly: true, runningOnly: true,
      groupExpansion: {}, sessionOrderByAccount: {}, sessionUpdatedAtByAccount: {},
      sessionMeta: {}, knownGroups: [],
    }))
    expect(createWorkspaceViewStore().create().getSnapshot()).toMatchObject({
      unreadOnly: true, runningOnly: false,
    })
  })

  it('leaves non-object stored data alone during filter normalization', () => {
    localStorage.setItem(V7, 'null')
    createWorkspaceViewStore()
    expect(localStorage.getItem(V7)).toBe('null')
  })

  it('keeps unread-only and running-only mutually exclusive', () => {
    const store = createWorkspaceViewStore().create()
    store.actions.setRunningOnly(true)
    expect(store.getSnapshot()).toMatchObject({ unreadOnly: false, runningOnly: true })
    expect(JSON.parse(localStorage.getItem(V7) ?? 'null')).toMatchObject({ runningOnly: true })
    expect(createWorkspaceViewStore().create().getSnapshot().runningOnly).toBe(true)
    store.actions.setUnreadOnly(true)
    expect(store.getSnapshot()).toMatchObject({ unreadOnly: true, runningOnly: false })
    store.actions.setRunningOnly(false)
    expect(store.getSnapshot()).toMatchObject({ unreadOnly: true, runningOnly: false })
    store.actions.setUnreadOnly(false)
    expect(store.getSnapshot()).toMatchObject({ unreadOnly: false, runningOnly: false })
  })
})
