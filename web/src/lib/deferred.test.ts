import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred } from './deferred.ts';

test('deferred resolves without Promise.withResolvers', async () => {
  const original = Promise.withResolvers;
  try {
    Promise.withResolvers = undefined as unknown as typeof Promise.withResolvers;
    const task = deferred<number>();
    task.resolve(42);
    assert.equal(await task.promise, 42);
  } finally {
    Promise.withResolvers = original;
  }
});

test('deferred rejects with the original error without Promise.withResolvers', async () => {
  const original = Promise.withResolvers;
  try {
    Promise.withResolvers = undefined as unknown as typeof Promise.withResolvers;
    const error = new Error('worker failed');
    const task = deferred<number>();
    task.reject(error);
    await assert.rejects(task.promise, (actual) => actual === error);
  } finally {
    Promise.withResolvers = original;
  }
});
