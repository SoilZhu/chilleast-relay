/**
 * ChillEast AI Relay Worker
 *
 * OpenAI-compatible relay: App -> Worker -> upstream provider.
 * - App sends POST /v1/chat/completions with `Authorization: Bearer <WORKER_API_KEY>`.
 * - Worker validates the shared key, swaps in UPSTREAM_MODEL / UPSTREAM_API_KEY,
 *   and proxies to UPSTREAM_BASE_URL. Switching provider/model later only
 *   requires changing Worker vars/secrets — no App update needed.
 * - Also hosts R2-backed ICS calendar subscriptions on ics.chilleast.soilzhu.su.
 *
 * Secrets (never commit):
 *   WORKER_API_KEY    shared key the App must present (== App DEFAULT_AI_API_KEY)
 *   UPSTREAM_API_KEY  upstream provider key (e.g. SiliconFlow)
 *
 * Vars (safe to keep in wrangler.jsonc / dashboard):
 *   UPSTREAM_BASE_URL default https://api.siliconflow.cn/v1
 *   UPSTREAM_MODEL    default Qwen/Qwen3.5-4B (real upstream id; empty = pass client model through)
 */

export interface Env {
  WORKER_API_KEY?: string;
  UPSTREAM_API_KEY?: string;
  UPSTREAM_BASE_URL?: string;
  UPSTREAM_MODEL?: string;
  chilleast_ics?: R2Bucket;
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...corsHeaders() },
  });
}

function errorResponse(message: string, status: number, extra?: Record<string, unknown>): Response {
  return jsonResponse({ error: { message, ...extra } }, status);
}

/** Timing-safe shared-key check (length leak avoided via SHA-256 pre-hash). */
async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const expected = (env.WORKER_API_KEY ?? '').trim();
  if (expected === '') return false;
  const header = request.headers.get('Authorization') ?? '';
  const match = /^Bearer\s+(.+)$/.exec(header.trim());
  if (match === null) return false;
  const provided = (match[1] ?? '').trim();
  if (provided === '') return false;
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', a),
    crypto.subtle.digest('SHA-256', b),
  ]);
  return crypto.subtle.timingSafeEqual(new Uint8Array(ha), new Uint8Array(hb));
}

function normalizeBaseUrl(raw: string | undefined | null): string {
  let url = (raw ?? '').trim();
  if (url === '') url = 'https://api.siliconflow.cn/v1';
  while (url.endsWith('/')) url = url.slice(0, -1);
  return url;
}

function upstreamChatUrl(env: Env): string {
  return `${normalizeBaseUrl(env.UPSTREAM_BASE_URL)}/chat/completions`;
}

async function handleChatCompletions(request: Request, env: Env): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return errorResponse('Unauthorized: invalid or missing API key', 401);
  }
  const upstreamKey = (env.UPSTREAM_API_KEY ?? '').trim();
  if (upstreamKey === '') {
    return errorResponse('Relay misconfigured: UPSTREAM_API_KEY is not set', 500);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorResponse('Invalid JSON body', 400);
  }

  const forcedModel = (env.UPSTREAM_MODEL ?? '').trim();
  if (forcedModel !== '') {
    // Central model control: App can keep sending any model; Worker decides.
    body.model = forcedModel;
  } else if (typeof body.model !== 'string' || body.model.trim() === '') {
    return errorResponse('Missing model in request body', 400);
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamChatUrl(env), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${upstreamKey}`,
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return errorResponse(
      `Upstream request failed: ${e instanceof Error ? e.message : String(e)}`,
      502,
    );
  }

  // Stream the upstream response straight through (supports stream:true too).
  const headers = new Headers(upstream.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

async function handleModels(request: Request, env: Env): Promise<Response> {
  if (!(await isAuthorized(request, env))) {
    return errorResponse('Unauthorized: invalid or missing API key', 401);
  }
  const model = (env.UPSTREAM_MODEL ?? '').trim();
  const data =
    model !== ''
      ? [{ id: model, object: 'model', owned_by: 'worker-relay' }]
      : [{ id: 'soilzhu-latest', object: 'model', owned_by: 'worker-relay' }];
  return jsonResponse({ object: 'list', data });
}

async function handleIcsRequest(request: Request, env: Env, url: URL): Promise<Response> {
  if (!env.chilleast_ics) {
    return errorResponse('R2 bucket binding chilleast_ics is not configured', 500);
  }

  const icsMatch = /^\/([0-9a-fA-F-]{36})\/timetable\.ics$/.exec(url.pathname);
  if (!icsMatch) {
    if (url.pathname === '/' || url.pathname === '/health') {
      return jsonResponse({ status: 'ok', service: 'chilleast-ics-service' });
    }
    return errorResponse('Invalid URL format. Expected /{uuid}/timetable.ics', 400);
  }

  const uuid = (icsMatch[1] ?? '').toLowerCase();
  const key = `${uuid}/timetable.ics`;

  if (request.method === 'GET' || request.method === 'HEAD') {
    const obj = await env.chilleast_ics.get(key);
    if (!obj) {
      return new Response('Calendar subscription not found or deleted', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          ...corsHeaders(),
        },
      });
    }

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    headers.set('Content-Type', 'text/calendar; charset=utf-8');
    headers.set('Content-Disposition', 'inline; filename="timetable.ics"');
    headers.set('Cache-Control', 'public, max-age=120, s-maxage=300');
    if (obj.httpEtag) {
      headers.set('ETag', obj.httpEtag);
    }
    for (const [k, v] of Object.entries(corsHeaders())) {
      headers.set(k, v);
    }

    return new Response(request.method === 'HEAD' ? null : obj.body, {
      status: 200,
      headers,
    });
  }

  if (request.method === 'PUT') {
    if (!(await isAuthorized(request, env))) {
      return errorResponse('Unauthorized: invalid or missing API key', 401);
    }

    const text = await request.text();
    if (!text || !text.includes('BEGIN:VCALENDAR')) {
      return errorResponse('Invalid ICS content', 400);
    }

    await env.chilleast_ics.put(key, text, {
      httpMetadata: {
        contentType: 'text/calendar; charset=utf-8',
      },
    });

    return jsonResponse({
      success: true,
      url: `https://ics.chilleast.soilzhu.su/${uuid}/timetable.ics`,
    });
  }

  if (request.method === 'DELETE') {
    if (!(await isAuthorized(request, env))) {
      return errorResponse('Unauthorized: invalid or missing API key', 401);
    }

    await env.chilleast_ics.delete(key);
    return jsonResponse({ success: true, deleted: key });
  }

  return errorResponse(`Method not allowed: ${request.method}`, 405);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders() });
      }

      // 优先分发 ics.chilleast.soilzhu.su 或包含 uuid/timetable.ics 的订阅请求
      if (
        url.hostname === 'ics.chilleast.soilzhu.su' ||
        /^\/[0-9a-fA-F-]{36}\/timetable\.ics$/.test(url.pathname)
      ) {
        return handleIcsRequest(request, env, url);
      }

      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
        return jsonResponse({ status: 'ok', service: 'chilleast-ai-relay' });
      }

      if (
        request.method === 'GET' &&
        (url.pathname === '/v1/models' || url.pathname === '/models')
      ) {
        return handleModels(request, env);
      }

      if (
        request.method === 'POST' &&
        (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')
      ) {
        return handleChatCompletions(request, env);
      }

      return errorResponse(`Not found: ${request.method} ${url.pathname}`, 404);
    } catch (e) {
      return errorResponse(`Relay error: ${e instanceof Error ? e.message : String(e)}`, 500);
    }
  },
};
