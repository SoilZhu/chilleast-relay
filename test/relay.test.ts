import { timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index';

if (typeof (crypto.subtle as { timingSafeEqual?: unknown }).timingSafeEqual !== 'function') {
  Object.defineProperty(crypto.subtle, 'timingSafeEqual', {
    value: (a: ArrayBufferView, b: ArrayBufferView) =>
      nodeTimingSafeEqual(
        new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
        new Uint8Array(b.buffer, b.byteOffset, b.byteLength),
      ),
  });
}

function createMemoryR2Bucket(): R2Bucket {
  const store = new Map<string, { body: string; httpMetadata?: R2HTTPMetadata }>();

  return {
    async get(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        version: '1',
        size: item.body.length,
        etag: 'test-etag',
        httpEtag: '"test-etag"',
        checksums: { toJSON: () => ({}) },
        uploaded: new Date(),
        httpMetadata: item.httpMetadata ?? {},
        customMetadata: {},
        range: undefined,
        storageClass: 'Standard',
        writeHttpMetadata(headers: Headers) {
          if (item.httpMetadata?.contentType) {
            headers.set('content-type', item.httpMetadata.contentType);
          }
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(item.body));
            controller.close();
          },
        }),
        bodyUsed: false,
        arrayBuffer: async () => new TextEncoder().encode(item.body).buffer,
        text: async () => item.body,
        json: async () => JSON.parse(item.body),
        blob: async () => new Blob([item.body]),
        bytes: async () => new TextEncoder().encode(item.body),
      } as unknown as R2ObjectBody;
    },
    async put(
      key: string,
      value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
      options?: R2PutOptions,
    ) {
      const body = typeof value === 'string' ? value : '';
      store.set(key, {
        body,
        httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
      });
      return {} as R2Object;
    },
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        store.delete(k);
      }
    },
  } as unknown as R2Bucket;
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    WORKER_API_KEY: 'test-worker-secret',
    UPSTREAM_API_KEY: 'sk-upstream-secret',
    UPSTREAM_BASE_URL: 'https://upstream.example.com/v1',
    UPSTREAM_MODEL: 'qwen-test-model',
    chilleast_ics: createMemoryR2Bucket(),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chilleast-llm-relay worker', () => {
  it('returns ok on GET /health and handles OPTIONS preflight', async () => {
    const env = makeEnv();

    const healthRes = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/health'),
      env,
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: 'ok', service: 'chilleast-ai-relay' });
    expect(healthRes.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const optRes = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/v1/chat/completions', {
        method: 'OPTIONS',
      }),
      env,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
  });

  it('enforces Bearer auth on /v1/models and returns configured model', async () => {
    const env = makeEnv();

    const unauth = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/v1/models'),
      env,
    );
    expect(unauth.status).toBe(401);

    const wrong = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/v1/models', {
        headers: { Authorization: 'Bearer wrong-key' },
      }),
      env,
    );
    expect(wrong.status).toBe(401);

    const ok = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/v1/models', {
        headers: { Authorization: 'Bearer test-worker-secret' },
      }),
      env,
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      object: 'list',
      data: [{ id: 'qwen-test-model', object: 'model', owned_by: 'worker-relay' }],
    });

    const fallbackEnv = makeEnv({ UPSTREAM_MODEL: '' });
    const fallbackRes = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/models', {
        headers: { Authorization: 'Bearer test-worker-secret' },
      }),
      fallbackEnv,
    );
    expect(await fallbackRes.json()).toEqual({
      object: 'list',
      data: [{ id: 'soilzhu-latest', object: 'model', owned_by: 'worker-relay' }],
    });
  });

  it('overrides model and proxies /v1/chat/completions to upstream', async () => {
    const env = makeEnv();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(sentBody.model).toBe('qwen-test-model');
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        'Bearer sk-upstream-secret',
      );
      return new Response(JSON.stringify({ id: 'chatcmpl-1', choices: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await worker.fetch(
      new Request('https://chilleast-llm-api.soilzhu.su/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-worker-secret',
        },
        body: JSON.stringify({
          model: 'client-requested-model',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://upstream.example.com/v1/chat/completions');
  });

  it('supports R2-backed ICS PUT, GET, HEAD, and DELETE with auth', async () => {
    const env = makeEnv();
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const icsUrl = `https://ics.chilleast.soilzhu.su/${uuid}/timetable.ics`;
    const sampleIcs = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';

    const missing = await worker.fetch(new Request(icsUrl), env);
    expect(missing.status).toBe(404);

    const unauthPut = await worker.fetch(
      new Request(icsUrl, { method: 'PUT', body: sampleIcs }),
      env,
    );
    expect(unauthPut.status).toBe(401);

    const invalidPut = await worker.fetch(
      new Request(icsUrl, {
        method: 'PUT',
        headers: { Authorization: 'Bearer test-worker-secret' },
        body: 'not-an-ics',
      }),
      env,
    );
    expect(invalidPut.status).toBe(400);

    const okPut = await worker.fetch(
      new Request(icsUrl, {
        method: 'PUT',
        headers: { Authorization: 'Bearer test-worker-secret' },
        body: sampleIcs,
      }),
      env,
    );
    expect(okPut.status).toBe(200);
    expect(await okPut.json()).toEqual({ success: true, url: icsUrl });

    const okGet = await worker.fetch(new Request(icsUrl), env);
    expect(okGet.status).toBe(200);
    expect(okGet.headers.get('Content-Type')).toBe('text/calendar; charset=utf-8');
    expect(await okGet.text()).toBe(sampleIcs);

    const okHead = await worker.fetch(new Request(icsUrl, { method: 'HEAD' }), env);
    expect(okHead.status).toBe(200);
    expect(await okHead.text()).toBe('');

    const okDelete = await worker.fetch(
      new Request(icsUrl, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test-worker-secret' },
      }),
      env,
    );
    expect(okDelete.status).toBe(200);

    const afterDelete = await worker.fetch(new Request(icsUrl), env);
    expect(afterDelete.status).toBe(404);
  });
});
