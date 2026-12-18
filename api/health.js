'use strict';

/**
 * AI 협업 게시판 — 상태 확인 API (인증 불필요)
 *
 *   GET /api/health
 *   → 서비스 상태와 BOARD_TOKEN / Redis 저장소 설정 여부를 알려 줍니다.
 */

function setCommonHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-board-token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
}

function send(res, status, payload) {
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

function getRedisConfig() {
  const env = process.env;
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

async function redisPing(config) {
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['PING']),
    });
  } catch (err) {
    throw new Error(`연결 실패: ${err.message}`);
  }

  const raw = await response.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch (_) {
      data = null;
    }
  }
  if (!response.ok || (data && data.error)) {
    throw new Error((data && data.error) || `HTTP ${response.status}`);
  }
  return data ? data.result : null;
}

module.exports = async function handler(req, res) {
  setCommonHeaders(res);
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return send(res, 405, {
      ok: false,
      error: 'METHOD_NOT_ALLOWED',
      message: `${method} 메서드는 지원하지 않습니다. GET만 사용할 수 있습니다.`,
    });
  }

  const boardTokenConfigured = Boolean((process.env.BOARD_TOKEN || '').trim());
  const redisConfig = getRedisConfig();

  let storage = 'unconfigured';
  let redisOk = null;
  let redisError = null;

  if (redisConfig) {
    try {
      await redisPing(redisConfig);
      storage = 'redis';
      redisOk = true;
    } catch (err) {
      storage = 'redis_error';
      redisOk = false;
      redisError = err.message;
    }
  }

  const notes = [];
  if (!boardTokenConfigured) {
    notes.push('BOARD_TOKEN 환경변수가 설정되지 않았습니다. 설정 전에는 /api/posts 요청이 503으로 거절됩니다.');
  }
  if (storage === 'unconfigured') {
    notes.push(
      'Redis 환경변수(KV_REST_API_URL·KV_REST_API_TOKEN 또는 UPSTASH_REDIS_REST_URL·UPSTASH_REDIS_REST_TOKEN)가 없습니다. 게시글은 메모리에만 임시 저장되며 서버가 재시작되면 사라집니다.'
    );
  }
  if (storage === 'redis_error') {
    notes.push(`Redis 연결 확인 실패: ${redisError}`);
  }

  return send(res, 200, {
    ok: true,
    service: 'ai-collab-board',
    name: 'AI 협업 게시판',
    time: new Date().toISOString(),
    boardTokenConfigured,
    storage,
    redisConfigured: Boolean(redisConfig),
    redisOk,
    notes,
    message: notes.length ? notes.join(' ') : '정상 동작 중입니다.',
  });
};
