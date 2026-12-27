import './fixtures/maestroModelKit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GameSave, Result, TextingResponse } from '@shared/types'
import { NO_SWITCHES, withMod } from '@shared/mods'
import { TEXT_REGENERATION_MOD, latestTextReply } from '@shared/textRegeneration'
import { useGameStore } from '../src/renderer/stores/gameStore'
import { useModsStore } from '../src/renderer/stores/modsStore'
import { useBunnyboardStore } from '../src/renderer/stores/bunnyboardStore'
import { regenerateTextReply, resetTextingLoop, retryFailedMessage, sendIncomingMessage, sendMessage } from '../src/renderer/stores/textingLoop'
import { persistRegeneratedConversation, writesSettled } from '../src/renderer/stores/loop/saves'
import { character, charactersById, charInfo, playthroughRecord, restoreApi, stubApi } from './fixtures'

vi.mock('../src/renderer/stores/photoTurn', () => ({ sendPhoto: vi.fn() }))

const thread = () => useGameStore.getState().bunnyboard.conversations.a

beforeEach(() => {
  vi.useFakeTimers()
  resetTextingLoop()
  useGameStore.getState().reset()
  useBunnyboardStore.getState().reset()
  useModsStore.setState({ switches: NO_SWITCHES })
  useGameStore.setState({
    playthroughId: 'p', date: 7, time: 0, chars: ['a'],
    characters: charactersById(character({ charId: 'a' })),
    charKeyToId: { sarah_rose: 'a' }, charInfo: { a: charInfo({ nameKnown: true }) },
    bunnyboard: { ...useGameStore.getState().bunnyboard, conversations: { a: {
      charId: 'a', unread: 0, summary: null, messages: []
    } } }
  })
})

afterEach(async () => {
  resetTextingLoop()
  await writesSettled()
  restoreApi()
  vi.useRealTimers()
  vi.clearAllMocks()
})

function api() {
  const complete = vi.fn<typeof window.api.llm.completeTexting>().mockResolvedValue({
    ok: true, data: { messages: ['Hello!'], summary: 'She said hello.', sendPhoto: true,
      photoPrompt: 'A selfie at the campus cafe', photoTier: 'everyday' }
  })
  stubApi({
    jobs: { onProgress: () => () => {} },
    llm: { onTextingDelta: () => () => {}, completeTexting: complete,
      classifyHangout: async () => ({ ok: true, data: { playerAsked: false, characterOffered: false, description: '' } }) },
    saves: { autosave: async () => ({ ok: true, data: useGameStore.getState().toGameSave() as GameSave }) }
  })
  return complete
}

async function finish(turn: Promise<void>) {
  await vi.advanceTimersByTimeAsync(60_000)
  await turn
}

describe('Incoming Texts in the combined package', () => {
  it.each([true, false])('retains incoming grouping and opt-in direction across save/load (regeneration initially %s)', async (on) => {
    const complete = api()
    complete.mockResolvedValue({ ok: true, data: { messages: ['Hello!'], summary: 'Hello recap' } })
    useModsStore.setState({ switches: withMod(NO_SWITCHES, TEXT_REGENERATION_MOD, on) })
    await finish(sendMessage('a', 'How are you?'))
    expect(latestTextReply(thread(), 7, 0)).not.toBeNull()
    await finish(sendIncomingMessage('a', 'She starts a new conversation'))
    expect(Boolean(latestTextReply(thread(), 7, 0))).toBe(on)

    const game = useGameStore.getState()
    const save: GameSave = { ...game.toGameSave(), playthroughId: 'p', saveId: 'test', saveDate: Date.now() }
    const serialized = JSON.stringify(save)
    expect(serialized.includes('She starts a new conversation')).toBe(on)
    expect(thread().messages.some(m => m.text.includes('She starts a new conversation'))).toBe(false)
    game.loadSave(JSON.parse(serialized), playthroughRecord({ chars: ['a'] }), game.characters)
    useModsStore.setState({ switches: NO_SWITCHES })
    expect(Boolean(latestTextReply(thread(), 7, 0))).toBe(on)
    await finish(sendMessage('a', 'Thanks'))
    expect(latestTextReply(thread(), 7, 0)?.sent?.text).toBe('Thanks')
  })

  it('replaces only the latest incoming exchange repeatedly, using its direction and pre-turn context', async () => {
    const complete = api()
    complete.mockResolvedValue({ ok: true, data: { messages: ['First text'], summary: 'First recap' } })
    await finish(sendIncomingMessage('a', 'Ask about the library'))
    const first = structuredClone(thread().messages)
    complete.mockResolvedValue({ ok: true, data: { messages: ['Rejected one', 'Rejected two'], summary: 'Rejected recap' } })
    await finish(sendIncomingMessage('a', 'Ask about dinner'))
    const group = thread().exTextBase!.replyTo
    const game = useGameStore.getState()
    const save = JSON.parse(JSON.stringify({ ...game.toGameSave(), playthroughId: 'p', saveId: 'test', saveDate: Date.now() }))
    game.loadSave(save, playthroughRecord({ chars: ['a'] }), game.characters)
    complete.mockResolvedValue({ ok: true, data: { messages: ['Dinner?', 'Your pick.', 'Tonight?'], summary: 'Dinner recap' } })
    for (let i = 0; i < 2; i++) {
      await regenerateTextReply('a', persistRegeneratedConversation)
      expect(thread().messages.slice(0, first.length)).toEqual(first)
      expect(thread().messages.slice(first.length).map(m => m.text)).toEqual(['Dinner?', 'Your pick.', 'Tonight?'])
      expect(thread().messages.slice(first.length).every(m => m.exReplyTo === group)).toBe(true)
      expect(thread().messages.every(m => m.sender === 'contact')).toBe(true)
      const request = complete.mock.calls.at(-1)![0].user
      expect(request).toContain('Ask about dinner')
      expect(request).toContain('First recap')
      expect(request).not.toContain('Rejected')
      expect(request).not.toContain('Dinner recap')
    }
  })

  it('keeps one incoming group through a partially delivered failure and retry', async () => {
    const complete = api()
    let emit!: (group: string, delta: string) => void
    let fail!: (result: Result<TextingResponse>) => void
    window.api.llm.onTextingDelta = listener => { emit = listener; return () => {} }
    complete.mockImplementationOnce(() => new Promise(resolve => { fail = resolve }))
    const pending = sendIncomingMessage('a', 'Ask about dinner')
    emit('texting:a', '{"messages":["Dinner?",')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(thread().messages.map(m => m.text)).toEqual(['Dinner?'])
    fail({ ok: false, error: { code: 'FAILED', message: 'offline' } })
    await finish(pending)
    const group = thread().exTextBase!.replyTo
    expect(latestTextReply(thread(), 7, 0)).toBeNull()
    complete.mockResolvedValue({ ok: true, data: { messages: ['Dinner?', 'Tonight?'], summary: 'Dinner recap' } })
    await finish(retryFailedMessage('a'))
    expect(latestTextReply(thread(), 7, 0)?.replyTo).toBe(group)
    expect(thread().messages.every(m => m.exReplyTo === group)).toBe(true)
    await regenerateTextReply('a', persistRegeneratedConversation)
    expect(thread().messages).toHaveLength(2)
  })

  it('starts an incoming exchange in a previously empty contact thread', async () => {
    const complete = api()
    complete.mockResolvedValue({ ok: true, data: { messages: ['Hello!'], summary: 'Hello recap' } })
    await finish(sendIncomingMessage('a', 'Say hello'))
    expect(thread().charId).toBe('a')
    expect(latestTextReply(thread(), 7, 0)?.incomingDirection).toBe('Say hello')
    await regenerateTextReply('a', persistRegeneratedConversation)
    expect(thread().messages).toHaveLength(1)
  })

  // Imports Photo Feature's entry, which loads the kit's renderer side: slow under a full run.
  it('passes incoming replies through the real photo registration and preserves its schema', async () => {
    useModsStore.setState({ switches: withMod(NO_SWITCHES, 'photo-feature', true) })
    const complete = api()
    await import('../src/renderer/modEntries/photo-feature')
    const { sendPhoto } = await import('../src/renderer/stores/photoTurn')
    await finish(sendIncomingMessage('a', 'She sends a selfie'))
    expect(complete.mock.calls[0][0].schema.schema.properties).toHaveProperty('sendPhoto')
    expect(sendPhoto).toHaveBeenCalledWith('a', useGameStore.getState().characters.a,
      expect.objectContaining({ sendPhoto: true, photoPrompt: 'A selfie at the campus cafe' }), true)
    expect(thread().messages.every(m => m.sender === 'contact')).toBe(true)
    expect(latestTextReply(thread(), 7, 0)).toBeNull()
  }, 20_000)
})
