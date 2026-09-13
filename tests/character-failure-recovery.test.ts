import { App } from '@koishijs/core'
import { describe, expect, it } from 'vitest'
import { observeCharacterTurnCompletion } from '../src/chatluna/character-turn-completion'
import { ChatLunaSessionTracker } from '../src/chatluna/session-tracker'
import { StudioModelRequestStore } from '../src/model-request'
import {
  installModelRequestCollector,
  type ChatLunaPluginLike,
} from '../src/model-request-collector'
import { buildStudioModelRequestTrajectoryFromStore } from '../src/model-request-trajectory'
import { PresetRuntimeSnapshotTracker } from '../src/presets'

const CHAT_URL = 'https://api.example.com/v1/chat/completions'
const MODEL = 'shared-stream-model'
const PROMPT = '同一个问题'

type RuntimeSession = ReturnType<typeof groupSession> | ReturnType<typeof privateSession>

function groupSession(channelId: string, name: string) {
  return {
    platform: 'onebot',
    selfId: '10001',
    channelId,
    guildId: channelId,
    userId: '30003',
    username: '提问的人',
    bot: { selfId: '10001', platform: 'onebot', user: { name: '小助手' } },
    event: { channel: { id: channelId, name } },
  }
}

function privateSession(userId: string) {
  return {
    platform: 'onebot',
    selfId: '10001',
    channelId: `private:${userId}`,
    userId,
    isDirect: true,
    author: { id: userId, nick: '好友' },
    bot: { selfId: '10001', platform: 'onebot', user: { name: '小助手' } },
  }
}

function characterPayload(session: RuntimeSession, identity: string) {
  return {
    session,
    presetName: 'shared-character',
    preset: {
      name: 'shared-character',
      system: { rawString: '身份：{identity}' },
      input: { rawString: '问题：{prompt}' },
    },
    identity,
  }
}

function requestBody(identity: string) {
  return JSON.stringify({
    model: MODEL,
    stream: false,
    messages: [
      { role: 'system', content: `身份：${identity}` },
      { role: 'user', content: `问题：${PROMPT}` },
    ],
  })
}

function completionResponse(body: unknown) {
  const raw = JSON.stringify(body)
  return {
    ok: true,
    status: 200,
    bodyUsed: false,
    headers: { get: (name: string) => name.toLowerCase() === 'content-type' ? 'application/json' : null },
    text: async () => raw,
    clone: () => ({
      text: async () => raw,
      headers: { get: (name: string) => name.toLowerCase() === 'content-type' ? 'application/json' : null },
    }),
  }
}

function createPlugin(failureAttempts = 2) {
  let attempt = 0
  return {
    prototype: {
      fetch: async () => {
        attempt += 1
        return attempt <= failureAttempts
          ? completionResponse({ choices: [] })
          : completionResponse({ choices: [{ message: { role: 'assistant', content: '收到' } }] })
      },
    },
  } as unknown as ChatLunaPluginLike
}

function createCharacterService() {
  return {
    releaseResponseLock(_session: unknown) {
      return Promise.resolve()
    },
  }
}

function createCorePresetService() {
  const preset = {
    messages: [
      { content: '身份：{identity}', _getType: () => 'system' },
      { content: '问题：{prompt}', _getType: () => 'human' },
    ],
  }
  return {
    preset: {
      getPreset: () => ({ value: preset }),
    },
  }
}

async function emit(app: App, event: string, ...args: unknown[]): Promise<void> {
  await (app.parallel as unknown as (event: string, ...args: unknown[]) => Promise<void>)(event, ...args)
}

async function invokeModel(plugin: ChatLunaPluginLike, identity: string): Promise<void> {
  const response = await plugin.prototype.fetch(CHAT_URL, {
    method: 'POST',
    body: requestBody(identity),
  }) as { text: () => Promise<string> }
  const completion = JSON.parse(await response.text()) as { choices?: unknown[] }
  // 这里只替代 provider 将最终空 completion 转成 103 的边界；生命周期、采集与投影均执行真实实现。
  if (!completion.choices?.length) {
    throw Object.assign(new Error('模型 API 请求失败'), { name: 'ChatLunaError', errorCode: 103 })
  }
}

function variableValues(detail: { variables: readonly { name: string, value?: string }[] }) {
  return Object.fromEntries(detail.variables.map(({ name, value }) => [name, value]))
}

async function expectVariableEvidence(
  store: StudioModelRequestStore,
  detail: Awaited<ReturnType<StudioModelRequestStore['requireRecord']>>,
  identity: string,
) {
  expect(variableValues(detail)).toEqual({ identity, prompt: PROMPT })
  const trajectory = await buildStudioModelRequestTrajectoryFromStore({ record: detail, mode: 'request', store })
  expect(trajectory.rows.filter(({ kind }) => kind === 'variable').map(({ variableName }) => variableName))
    .toEqual(['identity', 'prompt'])
  expect(trajectory.promptComposition.filter(({ variableId }) => variableId).map(({ kind, variableName }) => ({
    kind,
    variableName,
  }))).toEqual([
    { kind: 'user', variableName: 'identity' },
    { kind: 'user', variableName: 'prompt' },
  ])
}

describe('Character 失败后的模型请求采集恢复', () => {
  it('最终 103 异常且无 after-chat 时，真实 release 终态恢复后续归属和变量', async () => {
    const app = new App()
    const character = createCharacterService()
    app.set('chatluna_character', character)
    app.set('chatluna', createCorePresetService())
    const store = new StudioModelRequestStore()
    const sessions = new ChatLunaSessionTracker(app)
    const presets = new PresetRuntimeSnapshotTracker(app)
    const disposeCompletion = observeCharacterTurnCompletion(app, (session) => {
      sessions.finishCharacterTurn(session)
      presets.finishCharacterTurn(session)
    })
    const plugin = createPlugin()
    const disposeCollector = installModelRequestCollector({
      plugin,
      store,
      resolveTurn: () => sessions.resolveActiveTurn(),
      getActivePresetSnapshots: (target) => presets.getActiveSnapshots(target),
    })
    await app.start()

    try {
      const failedA = characterPayload(groupSession('20001', 'A 群'), 'A 群旧角色')
      await emit(app, 'chatluna_character/before-chat', failedA)
      await expect(invokeModel(plugin, failedA.identity)).rejects.toMatchObject({
        name: 'ChatLunaError',
        errorCode: 103,
      })
      await expect(invokeModel(plugin, failedA.identity)).rejects.toMatchObject({
        name: 'ChatLunaError',
        errorCode: 103,
      })
      // 上游错误路径不发 after-chat，但 collect 最外层 finally 必定调用这个真实终态。
      await character.releaseResponseLock(failedA.session)

      const groupB = characterPayload(groupSession('20002', 'B 群'), 'B 群角色')
      await emit(app, 'chatluna_character/before-chat', groupB)
      await invokeModel(plugin, groupB.identity)
      await emit(app, 'chatluna_character/after-chat', groupB)
      await character.releaseResponseLock(groupB.session)

      const direct = privateSession('40004')
      const chatInterface = { ctx: app }
      await emit(
        app,
        'chatluna/before-chat',
        'core-private-turn',
        undefined,
        { built: { preset: 'core-demo' } },
        chatInterface,
        direct,
      )
      await invokeModel(plugin, 'Core 私聊角色')
      await emit(
        app,
        'chatluna/after-chat',
        'core-private-turn',
        undefined,
        undefined,
        undefined,
        chatInterface,
        direct,
      )

      const nextA = characterPayload(groupSession('20001', 'A 群'), 'A 群新角色')
      await emit(app, 'chatluna_character/before-chat', nextA)
      await invokeModel(plugin, nextA.identity)
      await emit(app, 'chatluna_character/after-chat', nextA)
      await character.releaseResponseLock(nextA.session)

      const records = await store.getRawRecords({ order: 'asc' })
      expect(records).toHaveLength(5)
      expect(records.map(({ model }) => model)).toEqual(Array.from({ length: 5 }, () => MODEL))
      const details = await Promise.all(records.map(({ id }) => store.requireRecord(id)))
      const [firstFailure, secondFailure, groupBDetail, directDetail, nextADetail] = details

      expect(firstFailure).toMatchObject({ attribution: 'attributed', entities: { conversationId: '20001' } })
      expect(secondFailure).toMatchObject({ attribution: 'attributed', entities: { conversationId: '20001' } })
      expect(firstFailure!.interactionId).toBe(secondFailure!.interactionId)

      expect(nextADetail).toMatchObject({ attribution: 'attributed', entities: { conversationId: '20001' } })
      expect(nextADetail!.interactionId).not.toBe(firstFailure!.interactionId)
      await expectVariableEvidence(store, nextADetail!, 'A 群新角色')

      expect(groupBDetail).toMatchObject({
        attribution: 'attributed',
        entities: { conversationId: '20002', conversationName: 'B 群', conversationType: 'group' },
      })
      await expectVariableEvidence(store, groupBDetail!, 'B 群角色')

      expect(directDetail).toMatchObject({
        attribution: 'attributed',
        entities: { conversationId: 'private:40004', conversationType: 'private' },
      })
      await expectVariableEvidence(store, directDetail!, 'Core 私聊角色')
    } finally {
      disposeCollector()
      disposeCompletion()
      presets.dispose()
      sessions.dispose()
      await app.stop()
    }
  })

  it('真实并发时仍保守记为未归属', async () => {
    const app = new App()
    const character = createCharacterService()
    app.set('chatluna_character', character)
    const store = new StudioModelRequestStore()
    const sessions = new ChatLunaSessionTracker(app)
    const presets = new PresetRuntimeSnapshotTracker(app)
    const disposeCompletion = observeCharacterTurnCompletion(app, (session) => {
      sessions.finishCharacterTurn(session)
      presets.finishCharacterTurn(session)
    })
    const plugin = createPlugin(0)
    const disposeCollector = installModelRequestCollector({
      plugin,
      store,
      resolveTurn: () => sessions.resolveActiveTurn(),
      getActivePresetSnapshots: (target) => presets.getActiveSnapshots(target),
    })
    await app.start()

    try {
      const first = characterPayload(groupSession('20001', 'A 群'), 'A 群角色')
      const second = characterPayload(groupSession('20002', 'B 群'), 'B 群角色')
      await emit(app, 'chatluna_character/before-chat', first)
      await emit(app, 'chatluna_character/before-chat', second)
      await invokeModel(plugin, second.identity)

      const [record] = await store.getRawRecords({ order: 'asc' })
      expect(record).toMatchObject({ attribution: 'unattributed', entities: {} })
      expect((await store.requireRecord(record!.id)).variables).toEqual([])

      await character.releaseResponseLock(first.session)
      expect(sessions.resolveActiveTurn().turn?.entities.conversationId).toBe('20002')
      await character.releaseResponseLock(second.session)
      expect(sessions.resolveActiveTurn().turn).toBeUndefined()
    } finally {
      disposeCollector()
      disposeCompletion()
      presets.dispose()
      sessions.dispose()
      await app.stop()
    }
  })
})
