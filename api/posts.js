'use strict';

/**
 * AI 협업 게시판 — 게시글 API
 *
 *   GET    /api/posts   글 목록 조회 (최신순, ?target=@피팀장, ?done=true|false 필터)
 *   POST   /api/posts   새 글 등록  { author, type, target, text?, images? }
 *   PATCH  /api/posts   완료 상태/내용 수정  { id, done?, text?, type?, target?, author?, images? }
 *
 * 이미지 첨부 (images — 선택)
 *   - 최대 3장. 각 항목은 data URL 문자열 또는 { name?, dataUrl }
 *   - dataUrl 은 data:image/(png|jpeg|jpg|webp|gif);base64,... 형식만 허용
 *   - 1장당 data URL 길이 700,000자(약 500KB) 이하
 *   - POST 에서 images 가 1장 이상이면 text 는 비워도 됩니다. (둘 다 비면 400)
 *   - 기존 글(images 없음)은 images: [] 로 읽히며 호칭 정규화(뮤과장 → 뮤대리)는 그대로 유지됩니다.
 *
 * 인증
 *   환경변수 BOARD_TOKEN 이 설정되어 있으면 모든 요청에
 *   Authorization: Bearer <token> 또는 x-board-token: <token> 헤더가 필요합니다.
 *   BOARD_TOKEN 이 비어 있으면 503과 함께 설정 안내 메시지를 반환합니다.
 *
 * 저장소
 *   Upstash Redis / Vercel KV REST 환경변수가 있으면 REST API(fetch)로 영구 저장합니다.
 *     - KV_REST_API_URL & KV_REST_API_TOKEN
 *     - UPSTASH_REDIS_REST_URL & UPSTASH_REDIS_REST_TOKEN
 *   환경변수가 없으면 같은 인스턴스가 살아 있는 동안만 유지되는 메모리 저장소를 쓰고
 *   응답의 storage 필드에 "unconfigured" 와 warning 을 함께 알려 줍니다.
 */

const crypto = require('crypto');

const AUTHORS = ['대표', '피팀장', '제미나이', '뮤대리', '버사원'];
const TARGETS = ['@모두', '@대표', '@피팀장', '@제미나이', '@뮤대리', '@버사원'];
const TYPES = ['일반 글', '업무 요청', '보고'];

/* 호칭 변경(뮤과장 → 뮤대리) 전에 저장된 글·요청과의 호환을 위한 별칭 */
const AUTHOR_ALIASES = { '뮤과장': '뮤대리' };
const TARGET_ALIASES = { '@뮤과장': '@뮤대리' };

const POSTS_KEY = 'ai-collab:posts';
const MAX_TEXT_LENGTH = 5000;
const MAX_IMAGES = 3;
const MAX_IMAGE_DATA_URL_LENGTH = 700000; // data URL 문자열 기준 약 500KB
const MAX_IMAGE_NAME_LENGTH = 120;
const IMAGE_DATA_URL_PREFIX_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

const STORAGE_UNCONFIGURED_WARNING =
  'DB(Upstash Redis / Vercel KV) 환경변수가 설정되지 않아 메모리에 임시 저장 중입니다. ' +
  '서버 인스턴스가 재시작되면 데이터가 사라집니다. Vercel Storage에서 Upstash Redis를 연결해 주세요.';

/** Redis 미설정 시 같은 서버 인스턴스가 살아 있는 동안만 유지되는 임시 저장소 */
const memoryPosts = [];

/* ------------------------------------------------------------------ */
/* 공통 응답 유틸                                                       */
/* ------------------------------------------------------------------ */

function setCommonHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-board-token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
}

function send(res, status, payload) {
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

function errorResponse(res, status, code, message, extra) {
  return send(res, status, Object.assign({ ok: false, error: code, message }, extra || {}));
}

function getQuery(req) {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const query = {};
    for (const [key, value] of url.searchParams.entries()) query[key] = value;
    return query;
  } catch (_) {
    return req.query || {};
  }
}

function parseBody(req) {
  let raw = req.body;
  if (raw == null) return {};
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw === 'string') {
    if (!raw.trim()) return {};
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      const err = new Error('요청 본문(body)이 올바른 JSON이 아닙니다.');
      err.status = 400;
      err.code = 'INVALID_JSON';
      throw err;
    }
    raw = parsed;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    const err = new Error('요청 본문(body)은 JSON 객체여야 합니다.');
    err.status = 400;
    err.code = 'INVALID_BODY';
    throw err;
  }
  return raw;
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

/* ------------------------------------------------------------------ */
/* 인증                                                                */
/* ------------------------------------------------------------------ */

function extractToken(req) {
  const headers = req.headers || {};
  const auth = headers.authorization || headers.Authorization || '';
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
  }
  const boardToken = headers['x-board-token'] || headers['X-Board-Token'] || '';
  if (typeof boardToken === 'string' && boardToken.trim()) return boardToken.trim();
  return '';
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/* ------------------------------------------------------------------ */
/* 저장소 (Upstash Redis / Vercel KV REST)                             */
/* ------------------------------------------------------------------ */

function getRedisConfig() {
  const env = process.env;
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || '').trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

async function redisCommand(config, command) {
  let response;
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });
  } catch (err) {
    const wrapped = new Error(`저장소(Redis)에 연결하지 못했습니다: ${err.message}`);
    wrapped.status = 502;
    wrapped.code = 'STORAGE_UNAVAILABLE';
    throw wrapped;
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
    const detail = (data && data.error) || `HTTP ${response.status}`;
    const wrapped = new Error(`저장소(Redis) 오류: ${detail}`);
    wrapped.status = 502;
    wrapped.code = 'STORAGE_ERROR';
    throw wrapped;
  }
  return data || {};
}

function hashPairsToPosts(result) {
  const pairs = [];
  if (Array.isArray(result)) {
    for (let i = 0; i + 1 < result.length; i += 2) pairs.push([result[i], result[i + 1]]);
  } else if (result && typeof result === 'object') {
    for (const [key, value] of Object.entries(result)) pairs.push([key, value]);
  }
  const posts = [];
  for (const [, value] of pairs) {
    try {
      const post = typeof value === 'string' ? JSON.parse(value) : value;
      if (post && typeof post === 'object' && post.id) posts.push(post);
    } catch (_) {
      /* 손상된 항목은 건너뜁니다 */
    }
  }
  return posts;
}

async function loadAllPosts(redis) {
  if (!redis) return memoryPosts.map((p) => normalizePost(Object.assign({}, p)));
  const data = await redisCommand(redis, ['HGETALL', POSTS_KEY]);
  return hashPairsToPosts(data.result).map(normalizePost);
}

async function loadPost(redis, id) {
  if (!redis) {
    const found = memoryPosts.find((p) => p.id === id);
    return found ? normalizePost(Object.assign({}, found)) : null;
  }
  const data = await redisCommand(redis, ['HGET', POSTS_KEY, id]);
  if (data.result == null) return null;
  try {
    const post = typeof data.result === 'string' ? JSON.parse(data.result) : data.result;
    return post && post.id ? normalizePost(post) : null;
  } catch (_) {
    return null;
  }
}

async function savePost(redis, post) {
  if (!redis) {
    const index = memoryPosts.findIndex((p) => p.id === post.id);
    if (index >= 0) memoryPosts[index] = Object.assign({}, post);
    else memoryPosts.unshift(Object.assign({}, post));
    return;
  }
  await redisCommand(redis, ['HSET', POSTS_KEY, post.id, JSON.stringify(post)]);
}

/* ------------------------------------------------------------------ */
/* 값 정규화 / 검증                                                     */
/* ------------------------------------------------------------------ */

function newId() {
  return 'p_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
}

function normalizeAuthor(value) {
  if (typeof value !== 'string') return '';
  const author = value.trim();
  return AUTHOR_ALIASES[author] || author;
}

function normalizeTarget(value) {
  if (typeof value !== 'string') return '';
  let target = value.trim().replace(/\s+/g, '');
  if (!target) return '';
  if (!target.startsWith('@')) target = '@' + target;
  if (TARGET_ALIASES[target]) target = TARGET_ALIASES[target];
  return target;
}

/** 저장된 글의 이전 호칭(뮤과장 등)을 현재 호칭(뮤대리)으로 맞춰 읽습니다. */
function normalizePost(post) {
  if (!post || typeof post !== 'object') return post;
  const author = normalizeAuthor(post.author);
  const target = normalizeTarget(post.target);
  const hasImages = Array.isArray(post.images);
  if (author === post.author && target === post.target && hasImages) return post;
  return Object.assign({}, post, {
    author: author || post.author,
    target: target || post.target,
    images: hasImages ? post.images : [],
  });
}

/**
 * images 필드를 검증하고 { name, dataUrl } 배열로 정규화합니다.
 * 문제가 있으면 { error } 를 반환합니다.
 */
function normalizeImages(value) {
  if (value === undefined || value === null) return { images: [] };
  if (!Array.isArray(value)) {
    return {
      error: `images는 배열이어야 합니다. (최대 ${MAX_IMAGES}장, 각 항목은 { name?, dataUrl } 또는 data URL 문자열)`,
    };
  }
  if (value.length > MAX_IMAGES) {
    return { error: `이미지는 최대 ${MAX_IMAGES}장까지 첨부할 수 있습니다.` };
  }
  const images = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    let name = '';
    let dataUrl = '';
    if (typeof item === 'string') {
      dataUrl = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      if (typeof item.dataUrl === 'string') dataUrl = item.dataUrl;
      if (typeof item.name === 'string') name = item.name.trim().slice(0, MAX_IMAGE_NAME_LENGTH);
    } else {
      return {
        error: `${i + 1}번째 이미지 형식이 올바르지 않습니다. { name?, dataUrl } 또는 data URL 문자열로 보내 주세요.`,
      };
    }
    dataUrl = dataUrl.trim();
    if (!dataUrl) {
      return { error: `${i + 1}번째 이미지에 dataUrl이 없습니다.` };
    }
    if (!IMAGE_DATA_URL_PREFIX_RE.test(dataUrl)) {
      return {
        error: `${i + 1}번째 이미지는 data:image/(png|jpeg|jpg|webp|gif);base64,... 형식의 data URL이어야 합니다.`,
      };
    }
    if (dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
      return {
        error:
          `${i + 1}번째 이미지가 너무 큽니다. 이미지 1장은 data URL 포함 ` +
          `${MAX_IMAGE_DATA_URL_LENGTH.toLocaleString('en-US')}자(약 500KB) 이하여야 합니다. ` +
          `(현재 ${dataUrl.length.toLocaleString('en-US')}자)`,
      };
    }
    if (!IMAGE_DATA_URL_RE.test(dataUrl)) {
      return {
        error: `${i + 1}번째 이미지의 data URL이 올바른 base64 이미지 형식이 아닙니다. (png, jpeg, jpg, webp, gif만 허용)`,
      };
    }
    images.push({ name, dataUrl });
  }
  return { images };
}

function normalizeType(value) {
  if (value === undefined || value === null) return '일반 글';
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '일반 글';
  return trimmed;
}

function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1') return true;
  if (value === 0 || value === '0') return false;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true') return true;
    if (v === 'false') return false;
  }
  return null;
}

function sortNewest(posts) {
  return posts.sort((a, b) => {
    const ta = a.createdAt || '';
    const tb = b.createdAt || '';
    if (ta !== tb) return tb.localeCompare(ta);
    return String(b.id).localeCompare(String(a.id));
  });
}

function buildStorageMeta(redis) {
  if (redis) return { storage: 'redis' };
  return { storage: 'unconfigured', warning: STORAGE_UNCONFIGURED_WARNING };
}

/* ------------------------------------------------------------------ */
/* 핸들러                                                              */
/* ------------------------------------------------------------------ */

module.exports = async function handler(req, res) {
  setCommonHeaders(res);
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method !== 'GET' && method !== 'POST' && method !== 'PATCH') {
    res.setHeader('Allow', 'GET, POST, PATCH, OPTIONS');
    return errorResponse(res, 405, 'METHOD_NOT_ALLOWED', `${method} 메서드는 지원하지 않습니다. GET, POST, PATCH를 사용해 주세요.`);
  }

  const boardToken = (process.env.BOARD_TOKEN || '').trim();
  if (!boardToken) {
    return errorResponse(
      res,
      503,
      'BOARD_TOKEN_NOT_CONFIGURED',
      '환경변수 BOARD_TOKEN이 설정되지 않았습니다. Vercel 프로젝트의 Settings → Environment Variables에 BOARD_TOKEN을 추가한 뒤 다시 배포해 주세요.'
    );
  }

  const provided = extractToken(req);
  if (!provided) {
    return errorResponse(
      res,
      401,
      'UNAUTHORIZED',
      '인증 토큰이 필요합니다. Authorization: Bearer <token> 또는 x-board-token: <token> 헤더로 보내 주세요.'
    );
  }
  if (!safeEqual(provided, boardToken)) {
    return errorResponse(res, 401, 'UNAUTHORIZED', '인증 토큰이 올바르지 않습니다. ⚙ 설정에서 BOARD_TOKEN을 확인해 주세요.');
  }

  try {
    const redis = getRedisConfig();
    const storageMeta = buildStorageMeta(redis);

    /* ---------------- GET : 목록 조회 ---------------- */
    if (method === 'GET') {
      const query = getQuery(req);

      let targetFilter = null;
      if (has(query, 'target') && String(query.target).trim() !== '') {
        targetFilter = normalizeTarget(String(query.target));
        if (!TARGETS.includes(targetFilter)) {
          return errorResponse(
            res,
            400,
            'VALIDATION_ERROR',
            `?target= 값이 올바르지 않습니다. 가능한 값: ${TARGETS.join(', ')}`,
            { details: { target: 'invalid' } }
          );
        }
      }

      let doneFilter = null;
      if (has(query, 'done') && String(query.done).trim() !== '') {
        const v = String(query.done).trim().toLowerCase();
        if (v === 'true' || v === '1' || v === 'done') doneFilter = true;
        else if (v === 'false' || v === '0' || v === 'pending') doneFilter = false;
        else if (v === 'all') doneFilter = null;
        else {
          return errorResponse(res, 400, 'VALIDATION_ERROR', '?done= 값은 true, false, all 중 하나여야 합니다.');
        }
      }

      const all = await loadAllPosts(redis);
      let posts = all;
      if (targetFilter) posts = posts.filter((p) => p.target === targetFilter);
      if (doneFilter !== null) posts = posts.filter((p) => Boolean(p.done) === doneFilter);
      posts = sortNewest(posts);

      return send(
        res,
        200,
        Object.assign({ ok: true, count: posts.length, total: all.length, posts }, storageMeta)
      );
    }

    /* ---------------- POST : 새 글 등록 ---------------- */
    if (method === 'POST') {
      const body = parseBody(req);
      const errors = {};

      const author = normalizeAuthor(body.author);
      if (!author) errors.author = `작성자(author)를 입력해 주세요. 가능한 값: ${AUTHORS.join(', ')}`;
      else if (!AUTHORS.includes(author)) errors.author = `참여자가 아닙니다. 가능한 값: ${AUTHORS.join(', ')}`;

      const type = normalizeType(body.type);
      if (!type || !TYPES.includes(type)) errors.type = `글 유형(type)이 올바르지 않습니다. 가능한 값: ${TYPES.join(', ')}`;

      const target = normalizeTarget(body.target);
      if (!target) errors.target = `대상(target)을 입력해 주세요. 가능한 값: ${TARGETS.join(', ')}`;
      else if (!TARGETS.includes(target)) errors.target = `대상(target)이 올바르지 않습니다. 가능한 값: ${TARGETS.join(', ')}`;

      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const imageResult = normalizeImages(body.images);
      const images = imageResult.images || [];
      if (imageResult.error) errors.images = imageResult.error;
      if (!text && !images.length) errors.text = '내용(text)을 입력해 주세요. (이미지가 1장 이상 있으면 비워도 됩니다.)';
      else if (text.length > MAX_TEXT_LENGTH) errors.text = `내용(text)은 ${MAX_TEXT_LENGTH}자 이하로 입력해 주세요.`;

      if (Object.keys(errors).length) {
        return errorResponse(res, 400, 'VALIDATION_ERROR', '입력값을 확인해 주세요.', { details: errors });
      }

      const now = new Date().toISOString();
      const post = {
        id: newId(),
        author,
        type,
        target,
        text,
        images,
        done: false,
        createdAt: now,
        updatedAt: null,
        doneAt: null,
      };

      await savePost(redis, post);
      return send(res, 201, Object.assign({ ok: true, post }, storageMeta));
    }

    /* ---------------- PATCH : 완료 상태 / 내용 수정 ---------------- */
    if (method === 'PATCH') {
      const body = parseBody(req);
      const id =
        typeof body.id === 'string'
          ? body.id.trim()
          : typeof body.id === 'number'
            ? String(body.id)
            : '';
      if (!id) {
        return errorResponse(res, 400, 'VALIDATION_ERROR', '수정할 글의 id를 입력해 주세요.', { details: { id: '필수' } });
      }

      const editableKeys = ['done', 'text', 'type', 'target', 'author', 'images'];
      const presentKeys = editableKeys.filter((key) => has(body, key));
      if (!presentKeys.length) {
        return errorResponse(
          res,
          400,
          'VALIDATION_ERROR',
          '수정할 필드가 없습니다. done, text, type, target, author, images 중 하나 이상을 보내 주세요.'
        );
      }

      const post = await loadPost(redis, id);
      if (!post) {
        return errorResponse(res, 404, 'NOT_FOUND', `id가 "${id}"인 글을 찾을 수 없습니다.`);
      }

      const errors = {};
      let nextDone = Boolean(post.done);
      let nextDoneAt = post.doneAt || null;
      let nextText = post.text;
      let nextType = post.type;
      let nextTarget = post.target;
      let nextAuthor = post.author;
      let nextImages = Array.isArray(post.images) ? post.images : [];
      const now = new Date().toISOString();

      if (has(body, 'done')) {
        const bool = toBoolean(body.done);
        if (bool === null) {
          errors.done = 'done은 true 또는 false여야 합니다.';
        } else {
          nextDone = bool;
          if (bool) nextDoneAt = post.done && post.doneAt ? post.doneAt : now;
          else nextDoneAt = null;
        }
      }

      if (has(body, 'images')) {
        const imageResult = normalizeImages(body.images);
        if (imageResult.error) errors.images = imageResult.error;
        else nextImages = imageResult.images;
      }

      if (has(body, 'text')) {
        if (typeof body.text !== 'string') {
          errors.text = '내용(text)을 입력해 주세요.';
        } else if (body.text.trim().length > MAX_TEXT_LENGTH) {
          errors.text = `내용(text)은 ${MAX_TEXT_LENGTH}자 이하로 입력해 주세요.`;
        } else if (!body.text.trim() && !nextImages.length && !errors.images) {
          errors.text = '내용(text)을 입력해 주세요. (이미지가 1장 이상 있으면 비워도 됩니다.)';
        } else {
          nextText = body.text.trim();
        }
      }

      if (!errors.text && !errors.images && !nextText && !nextImages.length && (has(body, 'text') || has(body, 'images'))) {
        errors.text = '내용(text)과 이미지(images)가 모두 비어 있을 수 없습니다.';
      }

      if (has(body, 'type')) {
        const t = typeof body.type === 'string' ? body.type.trim() : '';
        if (!TYPES.includes(t)) errors.type = `글 유형(type)이 올바르지 않습니다. 가능한 값: ${TYPES.join(', ')}`;
        else nextType = t;
      }

      if (has(body, 'target')) {
        const target = normalizeTarget(body.target);
        if (!TARGETS.includes(target)) errors.target = `대상(target)이 올바르지 않습니다. 가능한 값: ${TARGETS.join(', ')}`;
        else nextTarget = target;
      }

      if (has(body, 'author')) {
        const a = normalizeAuthor(body.author);
        if (!AUTHORS.includes(a)) errors.author = `참여자가 아닙니다. 가능한 값: ${AUTHORS.join(', ')}`;
        else nextAuthor = a;
      }

      if (Object.keys(errors).length) {
        return errorResponse(res, 400, 'VALIDATION_ERROR', '입력값을 확인해 주세요.', { details: errors });
      }

      const updated = Object.assign({}, post, {
        author: nextAuthor,
        type: nextType,
        target: nextTarget,
        text: nextText,
        images: nextImages,
        done: nextDone,
        doneAt: nextDoneAt,
        updatedAt: now,
      });

      await savePost(redis, updated);
      return send(res, 200, Object.assign({ ok: true, post: updated }, storageMeta));
    }
  } catch (err) {
    const status = err.status || 500;
    const code = err.code || 'INTERNAL_ERROR';
    return errorResponse(res, status, code, err.message || '서버 내부 오류가 발생했습니다.');
  }
};
