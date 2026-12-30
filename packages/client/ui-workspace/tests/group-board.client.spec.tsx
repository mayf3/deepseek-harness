// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId, SessionListState, SessionSummary, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { GroupBoard } from '../src/client/GroupBoard.tsx'
import { zh } from '../src/client/locales.ts'

const t = makeTranslate(zh, commonZh) as never
const sid = (id: string) => id as SessionId
const wid = (id: string) => id as WorkspaceId
const summary = (id: string, updatedAt: number): SessionSummary => ({
  id: sid(id), displayTitle: id, running: false, blank: false, updatedAt,
})
const state = (items: SessionSummary[]): SessionListState => ({
  ids: items.map(item => item.id), byId: Object.fromEntries(items.map(item => [item.id, item])),
  current: undefined, phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined,
})
const hook = <T,>(snapshot: T) => <U,>(selector: (value: T) => U): U => selector(snapshot)
const workspace: WorkspaceView = {
  workspaceId: wid('work'), path: '/projects/work', title: 'Work',
  sessionIds: [sid('a'), sid('b'), sid('c')],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}

afterEach(cleanup)

function props(overrides: Partial<Parameters<typeof GroupBoard>[0]> = {}): Parameters<typeof GroupBoard>[0] {
  return {
    open: true,
    onClose: vi.fn(),
    useSessions: hook(state([summary('a', 3), summary('b', 2), summary('c', 1)])),
    workspaces: [workspace],
    archivedSessionIds: [],
    sessionMeta: { a: { group: '前端' }, b: { group: '前端' }, c: { group: '后端' } },
    knownGroups: ['前端', '后端'],
    sessionOrderByAccount: { 'group:前端': ['b', 'a'], 'group:后端': ['c'] },
    setSessionGroup: vi.fn(),
    setSessionOrder: vi.fn(),
    removeGroup: vi.fn(),
    onOpenSession: vi.fn(),
    onAddGroup: vi.fn(),
    t,
    ...overrides,
  }
}

describe('GroupBoard', () => {
  it('renders exclusive group columns, opens cards, and exposes group actions', () => {
    const p = props()
    render(<GroupBoard {...p} />)
    expect(screen.getByRole('dialog', { name: '任务看板' })).toBeTruthy()
    expect(screen.getByText('前端')).toBeTruthy()
    expect(screen.getByText('后端')).toBeTruthy()
    expect(screen.getByText('未分组')).toBeTruthy()
    // Stored order is shared with the group list: b precedes a.
    expect(screen.getAllByText(/^[abc]$/).map(item => item.textContent)).toEqual(['b', 'a', 'c'])
    fireEvent.click(screen.getByText('a'))
    expect(p.onOpenSession).toHaveBeenCalledWith(sid('a'))
    expect(p.onClose).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '新建分组' }))
    expect(p.onAddGroup).toHaveBeenCalledOnce()
    fireEvent.click(screen.getAllByRole('button', { name: '删除分组' })[0]!)
    expect(p.removeGroup).toHaveBeenCalledWith('前端')
  })

  it('reorders inside a column and moves a card across columns', () => {
    const setSessionGroup = vi.fn()
    const setSessionOrder = vi.fn()
    render(<GroupBoard {...props({ setSessionGroup, setSessionOrder })} />)
    const a = screen.getByText('a').closest('article') as HTMLElement
    const b = screen.getByText('b').closest('article') as HTMLElement
    b.getBoundingClientRect = () => ({
      top: 100, bottom: 180, left: 0, right: 200, width: 200, height: 80,
      x: 0, y: 100, toJSON: () => ({}),
    })
    fireEvent.dragStart(a, { dataTransfer: { effectAllowed: '', setData: vi.fn() } })
    fireEvent.dragOver(b, { clientY: 110 })
    fireEvent.drop(b)
    expect(setSessionOrder).toHaveBeenCalledWith('group:前端', ['a', 'b'])
    expect(setSessionGroup).not.toHaveBeenCalled()

    setSessionOrder.mockClear()
    const aAgain = screen.getByText('a').closest('article') as HTMLElement
    fireEvent.dragStart(aAgain, { dataTransfer: { effectAllowed: '', setData: vi.fn() } })
    const cTarget = screen.getByText('c').closest('article') as HTMLElement
    cTarget.getBoundingClientRect = () => ({
      top: 200, bottom: 280, left: 0, right: 200, width: 200, height: 80,
      x: 0, y: 200, toJSON: () => ({}),
    })
    fireEvent.dragOver(cTarget, { clientY: 210 })
    fireEvent.drop(cTarget)
    expect(setSessionGroup).toHaveBeenCalledWith(sid('a'), '后端')
    expect(setSessionOrder).toHaveBeenCalledWith('group:前端', ['b'])
    expect(setSessionOrder).toHaveBeenCalledWith('group:后端', ['c', 'a'])
  })

  it('keeps one card per id and reports the highest priority status even outside a workspace', () => {
    const entries: SessionSummary[] = [
      { ...summary('review', 7), pendingInteraction: 'plan-review', running: true },
      { ...summary('approval', 6), pendingInteraction: 'approval' },
      { ...summary('question', 5), pendingInteraction: 'question' },
      { ...summary('active', 4), running: true },
      { ...summary('complete', 3), completed: true },
      { ...summary('unread', 2), completed: true },
      summary('idle', 1),
      { ...summary('new', 0), blank: true },
    ]
    const p = props({
      useSessions: hook(state(entries)),
      knownGroups: [], workspaces: [],
      sessionMeta: { unread: { unread: true, group: 'work' } },
      sessionOrderByAccount: { 'group:work': ['gone', 'unread', 'unread'] },
    })
    render(<GroupBoard {...p} />)
    expect(screen.getAllByRole('article')).toHaveLength(7)
    expect(screen.queryByText('新会话')).toBeNull()
    for (const label of ['计划待审', '等待审批', '等待回答', '进行中', '已完成', '未读', '空闲']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    expect(screen.getAllByText('未归属工作区')).toHaveLength(7)
  })

  it('supports top-half and section drops, and ignores external and abandoned drags', () => {
    const p = props()
    const { rerender } = render(<GroupBoard {...p} />)
    const a = screen.getByText('a').closest('article')!
    const b = screen.getByText('b').closest('article')!
    const front = screen.getByText('前端').closest('section')!
    const back = screen.getByText('后端').closest('section')!
    const dataTransfer = { effectAllowed: '', setData: vi.fn() }
    fireEvent.dragOver(a)
    fireEvent.dragOver(front)
    fireEvent.drop(front)
    expect(p.setSessionOrder).not.toHaveBeenCalled()

    fireEvent.dragStart(a, { dataTransfer })
    const event = createEvent.dragOver(b)
    Object.defineProperty(event, 'clientY', { value: -1 })
    fireEvent(b, event)
    expect(b.dataset.marker).toBe('true')
    fireEvent.drop(b)
    expect(p.setSessionOrder).toHaveBeenCalledWith('group:前端', ['a', 'b'])

    for (const zone of [back, b]) {
      fireEvent.dragStart(a, { dataTransfer })
      act(() => {
        fireEvent.dragEnd(a)
        fireEvent.dragOver(zone)
      })
      fireEvent.drop(zone)
      expect(p.setSessionOrder).toHaveBeenCalledTimes(1)
    }
    fireEvent.dragStart(a, { dataTransfer })
    fireEvent.dragOver(back)
    fireEvent.drop(back)
    expect(p.setSessionGroup).toHaveBeenCalledWith(sid('a'), '后端')
    expect(p.setSessionOrder).toHaveBeenCalledWith('group:后端', ['c', 'a'])

    fireEvent.dragStart(a, { dataTransfer })
    rerender(<GroupBoard {...p} knownGroups={['后端']} archivedSessionIds={[sid('a'), sid('b')]} />)
    fireEvent.drop(back)
    expect(p.setSessionGroup).toHaveBeenCalledTimes(1)
  })
})
