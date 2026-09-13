import type { Context } from 'koishi'
import { findChatLunaRuntime, readRecord } from './runtime'

type ReleaseResponseLock = (this: unknown, session: unknown, ...args: unknown[]) => unknown

type CharacterRuntime = Record<string, unknown> & {
  releaseResponseLock: ReleaseResponseLock
}

interface RuntimeState {
  service: CharacterRuntime
  original: ReleaseResponseLock
  wrapper: ReleaseResponseLock
  bindings: Set<RuntimeBinding>
}

interface RuntimeBinding {
  observer: CompletionObserver
  state: RuntimeState
  pending: WeakMap<object, number>
  pendingCount: number
  current: boolean
}

interface CompletionObserver {
  notify: (session: unknown) => void
  bindings: Set<RuntimeBinding>
  current?: RuntimeBinding
  disposed: boolean
}

interface CharacterEventRegistrar {
  (event: 'chatluna_character/before-chat', listener: (payload: unknown) => void): () => void
}

const runtimeStates = new WeakMap<object, RuntimeState>()

/**
 * 观察 chatluna-character 一轮响应真正退出的边界。
 *
 * Character 的 `after-chat` 只覆盖成功路径；它自己的 collect 回调则无论成功、提前返回还是抛错，都会在
 * 最外层 finally 调用公开的 `releaseResponseLock(session)`。这里在每次 before-chat 时懒解析当前服务并
 * 透明包装该方法，因此不需要声明注入，也能跟随 Character 后装或重载。
 */
export function observeCharacterTurnCompletion(
  ctx: Context,
  notify: (session: unknown) => void,
): () => void {
  const observer: CompletionObserver = {
    notify,
    bindings: new Set(),
    disposed: false,
  }
  const on = ctx.on.bind(ctx) as unknown as CharacterEventRegistrar
  const disposeListener = on('chatluna_character/before-chat', (payload) => {
    if (observer.disposed) return
    const session = readRecord(payload)?.session
    if (!session || typeof session !== 'object') return
    const service = findChatLunaRuntime(ctx, 'chatluna_character', acceptCharacterRuntime)
    if (!service) return
    const binding = selectBinding(observer, ensureRuntimeState(service))
    trackSession(binding, session)
  })

  return () => {
    if (observer.disposed) return
    observer.disposed = true
    disposeListener()
    for (const binding of [...observer.bindings]) detachBinding(binding)
    observer.current = undefined
  }
}

function acceptCharacterRuntime(service: Record<string, unknown>): CharacterRuntime | undefined {
  return typeof service.releaseResponseLock === 'function'
    ? service as CharacterRuntime
    : undefined
}

function ensureRuntimeState(service: CharacterRuntime): RuntimeState {
  const existing = runtimeStates.get(service)
  if (existing && service.releaseResponseLock === existing.wrapper) return existing

  const original = service.releaseResponseLock
  const state = {
    service,
    original,
    bindings: new Set<RuntimeBinding>(),
  } as RuntimeState
  state.wrapper = function (this: unknown, session: unknown, ...args: unknown[]) {
    // 必须在原方法之前同步通知。原实现会在返回前唤醒同会话等待者；放到 await 之后会让旧轮收尾
    // 误删已开始的新轮。通知失败只影响 Studio 自身，不得改变 Character 的返回值、异常或 this。
    for (const binding of [...state.bindings]) {
      if (!consumeSession(binding, session)) continue
      try {
        binding.observer.notify(session)
      } catch {}
      pruneInactiveBinding(binding)
    }
    return original.apply(this, [session, ...args])
  }
  service.releaseResponseLock = state.wrapper
  runtimeStates.set(service, state)
  return state
}

function selectBinding(observer: CompletionObserver, state: RuntimeState): RuntimeBinding {
  if (observer.current?.state === state) return observer.current

  if (observer.current) {
    observer.current.current = false
    pruneInactiveBinding(observer.current)
  }

  let binding = [...observer.bindings].find(candidate => candidate.state === state)
  if (!binding) {
    binding = {
      observer,
      state,
      pending: new WeakMap(),
      pendingCount: 0,
      current: true,
    }
    observer.bindings.add(binding)
    state.bindings.add(binding)
  } else {
    binding.current = true
  }
  observer.current = binding
  return binding
}

function trackSession(binding: RuntimeBinding, session: object): void {
  binding.pending.set(session, (binding.pending.get(session) ?? 0) + 1)
  binding.pendingCount += 1
}

function consumeSession(binding: RuntimeBinding, session: unknown): boolean {
  if (!session || typeof session !== 'object') return false
  const count = binding.pending.get(session)
  if (!count) return false
  if (count === 1) binding.pending.delete(session)
  else binding.pending.set(session, count - 1)
  binding.pendingCount -= 1
  return true
}

function pruneInactiveBinding(binding: RuntimeBinding): void {
  if (binding.current || binding.pendingCount > 0) return
  detachBinding(binding)
}

function detachBinding(binding: RuntimeBinding): void {
  binding.state.bindings.delete(binding)
  binding.observer.bindings.delete(binding)
  if (binding.observer.current === binding) binding.observer.current = undefined
  if (binding.state.bindings.size > 0) return

  const { service, wrapper, original } = binding.state
  if (service.releaseResponseLock === wrapper) service.releaseResponseLock = original
  if (runtimeStates.get(service) === binding.state) runtimeStates.delete(service)
}
