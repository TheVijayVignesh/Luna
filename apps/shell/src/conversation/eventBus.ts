/**
 * IEventBus — minimal Tauri-event-bus abstraction.
 *
 * The TauriVoiceAdapter subscribes to `assistant://voice_event`
 * and `assistant://status` events. The `@tauri-apps/api/event`
 * `listen` function is async, returns a Promise<UnlistenFn>,
 * and the listener signature is `(e: { payload: T }) => void`.
 *
 * Wrapping it in this interface lets the adapter take any
 * event source — the production Tauri one, a vitest fake,
 * or a noop for tests that don't care about IPC. The
 * adapter is unit-tested with a `FakeEventBus` that lets
 * the test push events directly without touching the Tauri
 * runtime.
 */

/** Per-listener unsubscribe handle. */
export type Unsubscribe = () => void;

/** A single subscription. */
export interface EventSubscription {
  event: string;
  /** Push a payload to the listener. */
  push(payload: unknown): void;
  /** Detach the listener. Idempotent. */
  unlisten(): void;
}

/** Minimal event-bus interface. The TauriVoiceAdapter
 *  reads from this; the production implementation
 *  (`TauriEventBus`) wraps `@tauri-apps/api/event`; tests
 *  use `FakeEventBus`. */
export interface IEventBus {
  /** Subscribe to an event by name. Returns the
   *  subscription so the test can push payloads. */
  subscribe(event: string): EventSubscription;
  /** Tear down all subscriptions. Idempotent. */
  dispose(): void;
}

/** Production implementation — wraps the Tauri event API.
 *  Constructed lazily so the module import doesn't fire
 *  the Tauri runtime until `subscribe()` is called. */
export class TauriEventBus implements IEventBus {
  private readonly subs: EventSubscription[] = [];
  private readonly listen: typeof import("@tauri-apps/api/event").listen;

  constructor(listen: typeof import("@tauri-apps/api/event").listen) {
    this.listen = listen;
  }

  subscribe(event: string): EventSubscription {
    let unlisten: Unsubscribe | null = null;
    let handler: ((payload: unknown) => void) | null = null;
    const sub: EventSubscription & {
      _attach?: (h: (payload: unknown) => void) => void;
    } = {
      event,
      push(payload: unknown) {
        if (handler) handler(payload);
      },
      // The TauriVoiceAdapter and BrainClaudeCode register
      // their per-event handler through this hook. In the
      // production bus the Tauri `listen` callback and the
      // test-facing `push()` both fan into it, so the two
      // paths behave identically.
      _attach(h: (payload: unknown) => void) {
        handler = h;
      },
      unlisten() {
        if (unlisten) {
          unlisten();
          unlisten = null;
        }
        handler = null;
      },
    };
    // Wire the Tauri listener asynchronously. Until the
    // Promise resolves, push() is a no-op (the production
    // adapter's start() is awaited before any events fire).
    void this.listen<unknown>(event, (e) => {
      if (handler) handler(e.payload);
    }).then((un) => {
      unlisten = un;
    });
    this.subs.push(sub);
    return sub;
  }

  dispose(): void {
    for (const s of this.subs) s.unlisten();
    this.subs.length = 0;
  }
}

/** In-memory test bus. The test can push payloads directly
 *  through the returned subscription objects. The
 *  `TauriVoiceAdapter` does not know the bus is fake. */
export class FakeEventBus implements IEventBus {
  private readonly subs: EventSubscription[] = [];

  subscribe(event: string): EventSubscription {
    const handlers = new Set<(payload: unknown) => void>();
    const sub: EventSubscription = {
      event,
      push(payload: unknown) {
        for (const h of handlers) h(payload);
      },
      unlisten() {
        handlers.clear();
      },
    };
    // Register a forwarder. The TauriVoiceAdapter attaches
    // its handlers via the returned subscription's `push`;
    // we expose a separate "attach" hook so the adapter
    // can register without knowing the bus is fake. The
    // adapter uses an internal Map<event, handler>.
    (sub as EventSubscription & { _attach: (h: (p: unknown) => void) => void })._attach = (h) => {
      handlers.add(h);
    };
    this.subs.push(sub);
    return sub;
  }

  /** Test helper: get the (only) subscription for an
   *  event so the test can read it back. */
  getSubscription(event: string): EventSubscription | undefined {
    return this.subs.find((s) => s.event === event);
  }

  dispose(): void {
    for (const s of this.subs) s.unlisten();
    this.subs.length = 0;
  }
}

/** Extended EventSubscription that lets the adapter register
 *  its listener. In production, `TauriEventBus` accepts
 *  the listener via the constructor; in tests, the fake
 *  accepts it via this `_attach` hook. The
 *  TauriVoiceAdapter uses a single signature for both. */
export interface AttachableSubscription extends EventSubscription {
  _attach?(handler: (payload: unknown) => void): void;
}
