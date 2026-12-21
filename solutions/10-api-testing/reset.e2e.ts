// 第 10 章「自分でやってみる」の解答例（request フィクスチャ版）。自分で書いてから見ること。
import type { APIRequest } from 'e2e';
import { describe, expect, test } from 'e2e';
import { z } from 'zod';

const Session = z.object({ sid: z.string() });
const Todo = z.object({ id: z.number(), title: z.string(), done: z.boolean(), createdAt: z.number() });

async function startSession(request: APIRequest): Promise<Record<string, string>> {
  const started = await request.post('/api/session');
  if (started.status !== 201) {
    throw new Error(`POST /api/session failed with ${started.status}`);
  }
  const { sid } = Session.parse(await started.json());
  return { 'X-Session-Id': sid };
}

async function createTodo(request: APIRequest, headers: Record<string, string>, title: string) {
  const res = await request.post('/api/todos', { headers, json: { title } });
  if (res.status !== 201) {
    throw new Error(`POST /api/todos failed with ${res.status}`);
  }
  return Todo.parse(await res.json());
}

describe('todos PATCH and reset API', () => {
  test('marks the second todo as done and leaves the first unchanged', async ({ request }) => {
    const headers = await startSession(request);
    const first = await createTodo(request, headers, 'one');
    const second = await createTodo(request, headers, 'two');

    const patched = await request.patch(`/api/todos/${second.id}`, {
      headers,
      json: { done: true },
    });
    const listRes = await request.get('/api/todos', { headers });
    const listBody: unknown = await listRes.json();

    expect(patched).toBeOK();
    expect(listRes).toBeOK();
    const todos = expect(listBody).toMatchSchema(z.array(Todo));
    expect(todos.filter((t) => t.done)).toHaveLength(1);
    expect(todos).toEqual([
      expect.objectContaining({ id: first.id, title: 'one', done: false }),
      expect.objectContaining({ id: second.id, title: 'two', done: true }),
    ]);
  });

  test('clears all todos via POST /api/reset', async ({ request }) => {
    const headers = await startSession(request);
    await createTodo(request, headers, 'one');
    await createTodo(request, headers, 'two');

    const reset = await request.post('/api/reset', { headers });
    const afterReset = await request.get('/api/todos', { headers });
    const afterBody: unknown = await afterReset.json();

    expect(reset.status).toBe(204);
    expect(afterReset).toBeOK();
    expect(afterBody).toEqual([]);
  });
});
