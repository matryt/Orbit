import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { HostKeyPromptRequest } from '../types/index.ts';
import { answerPrompt, queuePrompts, removePrompt, startRejectingPrompts } from './hostKeyPrompts.ts';

function prompt(id: string): HostKeyPromptRequest {
  return { request_id: id, host: 'example.com', port: 22, key_type: 'ssh-ed25519', fingerprint: 'SHA256:x', is_new: true };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets every settled promise run its callbacks. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const unexpected = (err: unknown) => assert.fail(`unexpected error: ${err}`);

/** Like the backend: only the first answer to a request is delivered. */
function fakeBackend(ids: string[]) {
  const pending = new Set(ids);
  const calls: string[] = [];
  return {
    calls,
    getPending: async () => [...pending].map(prompt),
    respond: async (id: string, decision: string) => {
      calls.push(`${id}:${decision}`);
      return pending.delete(id);
    },
  };
}

describe('host key prompt queue', () => {
  it('queues each request once', () => {
    const queue = queuePrompts([prompt('a')], [prompt('a'), prompt('b')]);
    assert.deepEqual(queue.map((p) => p.request_id), ['a', 'b']);
  });

  it('keeps the request when the answer could not be sent', async () => {
    let queue = [prompt('a')];
    const failing = async () => {
      throw new Error('ipc');
    };
    await assert.rejects(answerPrompt('a', 'reject', failing, (id) => (queue = removePrompt(queue, id))));
    assert.equal(queue.length, 1);
  });
});

describe('host key crash fallback', () => {
  it('rejects pending and new requests until stopped', async () => {
    const backend = fakeBackend(['a']);
    let emit!: (p: HostKeyPromptRequest) => void;
    let listening = true;
    const stop = startRejectingPrompts({
      ...backend,
      listen: async (cb) => {
        emit = cb;
        return () => (listening = false);
      },
      onError: unexpected,
    });
    await flush();
    emit(prompt('b'));
    await flush();
    assert.deepEqual([...new Set(backend.calls)], ['a:reject', 'b:reject']);

    stop();
    assert.equal(listening, false);
    const count = backend.calls.length;
    emit(prompt('c'));
    await flush();
    assert.equal(backend.calls.length, count);
  });

  it('leaves requests to the recovered dialog when the pending query resolves after closing', async () => {
    const query = deferred<HostKeyPromptRequest[]>();
    const backend = fakeBackend(['a']);
    const stop = startRejectingPrompts({
      ...backend,
      getPending: () => query.promise,
      listen: async () => () => {},
      onError: unexpected,
    });
    await flush();
    stop();
    query.resolve([prompt('a')]);
    await flush();
    assert.deepEqual(backend.calls, []);
  });

  it('does not strand a request whose rejection was in flight when the dialog recovered', async () => {
    const backend = fakeBackend(['a', 'b']);
    const inFlight = deferred<void>();
    const stop = startRejectingPrompts({
      getPending: async () => [prompt('a')],
      respond: async (id, decision) => {
        await inFlight.promise;
        return backend.respond(id, decision);
      },
      listen: () => new Promise(() => {}),
      onError: unexpected,
    });
    await flush();
    stop();

    // The recovered dialog queues the request before the rejection reaches the backend.
    let queue = queuePrompts([], await backend.getPending());
    assert.deepEqual(queue.map((p) => p.request_id), ['a', 'b']);
    inFlight.resolve();
    await flush();
    assert.deepEqual(backend.calls, ['a:reject']);

    let delivered: boolean | undefined;
    await answerPrompt(
      'a',
      'accept_once',
      async (id, decision) => (delivered = await backend.respond(id, decision)),
      (id) => (queue = removePrompt(queue, id))
    );
    assert.equal(delivered, false);
    assert.deepEqual(queue.map((p) => p.request_id), ['b']);
  });
});
