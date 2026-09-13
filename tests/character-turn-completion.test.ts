import { App } from '@koishijs/core'
import { describe, expect, it, vi } from 'vitest'
import { observeCharacterTurnCompletion } from '../src/chatluna/character-turn-completion'
import { ChatLunaSessionTracker } from '../src/chatluna/session-tracker'
import { PresetRuntimeSnapshotTracker } from '../src/presets'

function session(channelId = '20001') {
  return {
    platform: 'onebot',
    selfId: '10001',
    channelId,
    guildId: channelId,
    userId: '30003',
    bot: { selfId: '10001', platform: 'onebot' },
  }
}

function payload(value: ReturnType<typeof session>, identity = '旧角色') {
  return {
    session: value,
    presetName: 'shared-character',
    preset: {
      name: 'shared-character',
      system: { rawString: `身份：${identity}` },
      input: { rawString: '问题：{prompt}' },
    },
  }
}

async function emitBefore(app: App, value: ReturnType<typeof payload>): Promise<void> {
  await (app.parallel as unknown as (event: string, payload: unknown) => Promise<void>)(
    'chatluna_character/before-chat',
    value,
  )
}

describe('Character 真实终态观察', () => {
  it('同步通知后原样保留 this、参数、Promise 身份与异常', async () => {
    const app = new App()
    const order: string[] = []
    const returned = Promise.resolve('released')
    const thrown = new Error('release failed')
    let shouldThrow = false
    const original = vi.fn(function (this: unknown, _session: unknown, marker: string) {
      order.push('original')
      expect(this).toBe(service)
      if (shouldThrow) throw thrown
      return returned
    })
    const service = { releaseResponseLock: original }
    app.set('chatluna_character', service)
    const dispose = observeCharacterTurnCompletion(app, () => {
      order.push('notify')
      throw new Error('Studio notification failed')
    })
    await app.start()

    try {
      const current = session()
      await emitBefore(app, payload(current))
      const actual = service.releaseResponseLock(current, 'first')
      expect(actual).toBe(returned)
      expect(order).toEqual(['notify', 'original'])
      expect(original).toHaveBeenLastCalledWith(current, 'first')

      order.length = 0
      shouldThrow = true
      await emitBefore(app, payload(current, '新角色'))
      expect(() => service.releaseResponseLock(current, 'second')).toThrow(thrown)
      expect(order).toEqual(['notify', 'original'])
      expect(original).toHaveBeenLastCalledWith(current, 'second')

      dispose()
      expect(service.releaseResponseLock).toBe(original)
    } finally {
      dispose()
      await app.stop()
    }
  })

  it('多个观察者任意卸载时只移除自己，最后一个卸载恢复原方法', async () => {
    const app = new App()
    const original = vi.fn((_session: unknown) => undefined)
    const service = { releaseResponseLock: original }
    app.set('chatluna_character', service)
    const first = vi.fn()
    const second = vi.fn()
    const disposeFirst = observeCharacterTurnCompletion(app, first)
    const disposeSecond = observeCharacterTurnCompletion(app, second)
    await app.start()

    try {
      const current = session()
      await emitBefore(app, payload(current))
      const wrapped = service.releaseResponseLock
      expect(wrapped).not.toBe(original)

      disposeFirst()
      expect(service.releaseResponseLock).toBe(wrapped)
      service.releaseResponseLock(current)
      expect(first).not.toHaveBeenCalled()
      expect(second).toHaveBeenCalledTimes(1)

      disposeSecond()
      expect(service.releaseResponseLock).toBe(original)
    } finally {
      disposeFirst()
      disposeSecond()
      await app.stop()
    }
  })

  it('服务后装与替换后在下一次 before-chat 懒绑定当前实例', async () => {
    const app = new App()
    const notify = vi.fn()
    const dispose = observeCharacterTurnCompletion(app, notify)
    await app.start()

    try {
      const firstOriginal = vi.fn((_session: unknown) => undefined)
      const firstService = { releaseResponseLock: firstOriginal }
      app.set('chatluna_character', firstService)
      const firstSession = session('20001')
      await emitBefore(app, payload(firstSession))
      firstService.releaseResponseLock(firstSession)
      expect(notify).toHaveBeenCalledTimes(1)

      app.set('chatluna_character', undefined)
      const secondOriginal = vi.fn((_session: unknown) => undefined)
      const secondService = { releaseResponseLock: secondOriginal }
      app.set('chatluna_character', secondService)
      const secondSession = session('20002')
      await emitBefore(app, payload(secondSession))
      expect(firstService.releaseResponseLock).toBe(firstOriginal)
      secondService.releaseResponseLock(secondSession)
      expect(notify).toHaveBeenCalledTimes(2)

      dispose()
      expect(secondService.releaseResponseLock).toBe(secondOriginal)
    } finally {
      dispose()
      await app.stop()
    }
  })

  it('原 release 唤醒同 session 新轮时，旧轮已先收尾且新轮保持活动', async () => {
    const app = new App()
    const sessions = new ChatLunaSessionTracker(app)
    const presets = new PresetRuntimeSnapshotTracker(app)
    const current = session()
    const nextPayload = payload(current, '新角色')
    const original = vi.fn(function (_session: unknown) {
      return emitBefore(app, nextPayload)
    })
    const service = { releaseResponseLock: original }
    app.set('chatluna_character', service)
    const dispose = observeCharacterTurnCompletion(app, (releasedSession) => {
      sessions.finishCharacterTurn(releasedSession)
      presets.finishCharacterTurn(releasedSession)
    })
    await app.start()

    try {
      await emitBefore(app, payload(current))
      const firstInteraction = sessions.resolveActiveTurn().turn?.interactionId
      await service.releaseResponseLock(current)

      const nextTurn = sessions.resolveActiveTurn().turn
      expect(nextTurn?.interactionId).toBeTruthy()
      expect(nextTurn?.interactionId).not.toBe(firstInteraction)
      expect(presets.getActiveSnapshots({ botId: '10001', conversationId: '20001' })[0]?.templates[0])
        .toMatchObject({ template: '身份：新角色' })
    } finally {
      dispose()
      presets.dispose()
      sessions.dispose()
      await app.stop()
    }
  })

  it('过期或无关 session 的 release 不删除同目标后继轮', async () => {
    const app = new App()
    const sessions = new ChatLunaSessionTracker(app)
    const presets = new PresetRuntimeSnapshotTracker(app)
    const service = { releaseResponseLock: vi.fn((_session: unknown) => undefined) }
    app.set('chatluna_character', service)
    const dispose = observeCharacterTurnCompletion(app, (releasedSession) => {
      sessions.finishCharacterTurn(releasedSession)
      presets.finishCharacterTurn(releasedSession)
    })
    await app.start()

    try {
      const stale = session()
      const next = session()
      await emitBefore(app, payload(stale, '旧角色'))
      await emitBefore(app, payload(next, '新角色'))

      service.releaseResponseLock({ ...stale })
      expect(sessions.activeTurnCount).toBe(1)
      service.releaseResponseLock(stale)
      expect(sessions.activeTurnCount).toBe(1)
      expect(presets.getActiveSnapshots({ botId: '10001', conversationId: '20001' })[0]?.templates[0])
        .toMatchObject({ template: '身份：新角色' })

      service.releaseResponseLock(next)
      expect(sessions.activeTurnCount).toBe(0)
      expect(presets.getActiveSnapshots({ botId: '10001', conversationId: '20001' })).toEqual([])
    } finally {
      dispose()
      presets.dispose()
      sessions.dispose()
      await app.stop()
    }
  })
})
