import { isSessionId } from './gateway-wire.js';
import { SELECTION_ID } from './config-schema.js';

export interface RemoteRequestBinding {
  readonly requestId: string;
  readonly sessionId: string;
}

/** The host adapter obtains a binding only from authenticated admission metadata. */
export class RemoteLifecycleGate {
  readonly #bindings = new Map<string, RemoteRequestBinding>();
  #closed = false;

  bind({ requestId, sessionId }: RemoteRequestBinding): () => void {
    if (this.#closed || !SELECTION_ID.test(requestId) || !isSessionId(sessionId) || this.#bindings.has(requestId)) {
      throw new Error('Cannot bind the Rovewire request to this Session');
    }
    const binding = { requestId, sessionId };
    this.#bindings.set(requestId, binding);
    return () => {
      if (this.#bindings.get(requestId) === binding) this.#bindings.delete(requestId);
    };
  }

  /** Unbound and mismatched local events exit before projection, logging, or I/O. */
  async forward(
    binding: Partial<RemoteRequestBinding> | undefined,
    publishBoundEvent: (binding: RemoteRequestBinding) => Promise<void>,
  ): Promise<boolean> {
    const requestId = binding?.requestId;
    const sessionId = binding?.sessionId;
    if (requestId === undefined || sessionId === undefined || this.#bindings.get(requestId)?.sessionId !== sessionId) {
      return false;
    }
    await publishBoundEvent({ requestId, sessionId });
    return true;
  }

  close(): void {
    this.#closed = true;
    this.#bindings.clear();
  }
}
