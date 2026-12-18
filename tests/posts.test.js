'use strict';

/**
 * api/posts.js 핸들러 로컬 단위 테스트 (외부 Redis·네트워크 없이 실행)
 *
 *   node --test tests/
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const handler = require(path.join(__dirname, '..', 'api', 'posts.js'));

const TOKEN = 'test-board-token';
const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const JPEG_1X1 = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EH//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EH//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EH//2Q==';

const BASE_ENV = {
  BOARD_TOKEN: TOKEN,
};

function resetEnv() {
  for (const key of [
    'KV_REST_API_URL',
    'KV_REST_API_TOKEN',
    'UPSTASH_REDIS_REST_URL',
    'UPSTASH_REDIS_REST_TOKEN',
  ]) {
    delete process.env[key];
  }
  Object.assign(process.env, BASE_ENV);
}

function makeRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
    end(chunk) {
      this.body = chunk == null ? '' : String(chunk);
    },
  };
  return res;
}

async function call(method, body, options = {}) {
  const headers = Object.assign(
    { authorization: `Bearer ${options.token === undefined ? TOKEN : options.token}` },
    options.headers || {}
  );
  const req = {
    method,
    headers,
    url: options.url || '/api/posts',
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  };
  const res = makeRes();
  await handler(req, res);
  let json = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch (_) {
    json = null;
  }
  return { status: res.statusCode, json, res };
}

function postBody(overrides = {}) {
  return Object.assign(
    { author: '버사원', type: '보고', target: '@모두', text: '오늘 날씨 그림입니다.' },
    overrides
  );
}

test.beforeEach(() => {
  resetEnv();
});

test('POST: 텍스트 + 이미지(객체/문자열 혼합) 등록 → { name, dataUrl } 로 정규화', async () => {
  const { status, json } = await call(
    'POST',
    postBody({
      images: [
        { name: 'weather.png', dataUrl: PNG_1X1 },
        JPEG_1X1,
        { dataUrl: PNG_1X1, name: '  두번째.png  ' },
      ],
    })
  );
  assert.equal(status, 201);
  assert.equal(json.ok, true);
  assert.equal(json.post.text, '오늘 날씨 그림입니다.');
  assert.equal(json.post.done, false);
  assert.equal(json.post.images.length, 3);
  assert.deepEqual(json.post.images[0], { name: 'weather.png', dataUrl: PNG_1X1 });
  assert.deepEqual(json.post.images[1], { name: '', dataUrl: JPEG_1X1 });
  assert.deepEqual(json.post.images[2], { name: '두번째.png', dataUrl: PNG_1X1 });
});

test('POST: 빈 텍스트 + 이미지 1장 등록 가능', async () => {
  const { status, json } = await call(
    'POST',
    postBody({ text: '   ', images: [{ name: 'only.png', dataUrl: PNG_1X1 }] })
  );
  assert.equal(status, 201);
  assert.equal(json.post.text, '');
  assert.equal(json.post.images.length, 1);
  assert.equal(json.post.images[0].name, 'only.png');
});

test('POST: 텍스트도 이미지도 비면 400 VALIDATION_ERROR', async () => {
  const { status, json } = await call('POST', postBody({ text: '  ' }));
  assert.equal(status, 400);
  assert.equal(json.error, 'VALIDATION_ERROR');
  assert.ok(json.details.text);
  assert.equal(json.details.images, undefined);
});

test('POST: 이미지 4장(최대 3장 초과) → 400', async () => {
  const { status, json } = await call(
    'POST',
    postBody({ images: [PNG_1X1, PNG_1X1, PNG_1X1, PNG_1X1] })
  );
  assert.equal(status, 400);
  assert.equal(json.error, 'VALIDATION_ERROR');
  assert.match(json.details.images, /최대 3장/);
});

test('POST: 허용되지 않은 형식(svg, text/html, http URL) → 400', async () => {
  for (const bad of [
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'data:text/html;base64,PHNjcmlwdD4=',
    'https://example.com/a.png',
    'data:image/png;base64,***not-base64***',
    '',
  ]) {
    const { status, json } = await call('POST', postBody({ images: [{ name: 'x', dataUrl: bad }] }));
    assert.equal(status, 400, `bad dataUrl: ${bad}`);
    assert.equal(json.error, 'VALIDATION_ERROR');
    assert.match(json.details.images, /dataUrl|data URL|형식/);
  }
});

test('POST: 이미지 1장 길이 제한(700,000자) 경계 및 초과', async () => {
  const prefix = 'data:image/png;base64,';
  const exact = prefix + 'A'.repeat(700000 - prefix.length);
  assert.equal(exact.length, 700000);

  const ok = await call('POST', postBody({ images: [exact] }));
  assert.equal(ok.status, 201);
  assert.equal(ok.json.post.images[0].dataUrl.length, 700000);

  const tooBig = exact + 'A';
  const bad = await call('POST', postBody({ images: [tooBig] }));
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'VALIDATION_ERROR');
  assert.match(bad.json.details.images, /너무 큽니다/);
  assert.match(bad.json.details.images, /700,000자/);
});

test('POST: images 가 배열이 아니거나 dataUrl 누락 → 400', async () => {
  const notArray = await call('POST', postBody({ images: PNG_1X1 }));
  assert.equal(notArray.status, 400);
  assert.match(notArray.json.details.images, /배열/);

  const missing = await call('POST', postBody({ images: [{ name: 'x' }] }));
  assert.equal(missing.status, 400);
  assert.match(missing.json.details.images, /dataUrl/);

  const wrongItem = await call('POST', postBody({ images: [123] }));
  assert.equal(wrongItem.status, 400);
  assert.match(wrongItem.json.details.images, /형식/);
});

test('POST: 기존 호칭 정규화(뮤과장 → 뮤대리) 유지', async () => {
  const { status, json } = await call(
    'POST',
    postBody({ author: '뮤과장', target: '@뮤과장', text: '호칭 확인' })
  );
  assert.equal(status, 201);
  assert.equal(json.post.author, '뮤대리');
  assert.equal(json.post.target, '@뮤대리');
  assert.deepEqual(json.post.images, []);
});

test('GET: 이미지 없는 기존 글도 images: [] 로 반환', async () => {
  const { status, json } = await call('GET');
  assert.equal(status, 200);
  assert.ok(Array.isArray(json.posts));
  assert.ok(json.posts.length > 0);
  for (const post of json.posts) assert.ok(Array.isArray(post.images));
});

test('PATCH: done 처리 시 images 유지 · images 교체/삭제 · 검증', async () => {
  const created = await call(
    'POST',
    postBody({ text: '수정 테스트', images: [{ name: 'a.png', dataUrl: PNG_1X1 }] })
  );
  assert.equal(created.status, 201);
  const id = created.json.post.id;

  const done = await call('PATCH', { id, done: true });
  assert.equal(done.status, 200);
  assert.equal(done.json.post.done, true);
  assert.equal(done.json.post.images.length, 1);
  assert.equal(done.json.post.images[0].name, 'a.png');

  const replaced = await call('PATCH', { id, images: [{ name: 'b.jpg', dataUrl: JPEG_1X1 }] });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.json.post.images.length, 1);
  assert.deepEqual(replaced.json.post.images[0], { name: 'b.jpg', dataUrl: JPEG_1X1 });

  const invalid = await call('PATCH', { id, images: ['data:image/svg+xml;base64,AAAA'] });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, 'VALIDATION_ERROR');
  assert.ok(invalid.json.details.images);

  const tooMany = await call('PATCH', { id, images: [PNG_1X1, PNG_1X1, PNG_1X1, PNG_1X1] });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.json.details.images, /최대 3장/);

  const cleared = await call('PATCH', { id, images: [] });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json.post.images, []);
  assert.equal(cleared.json.post.text, '수정 테스트');
});

test('PATCH: 이미지가 있는 글은 text 를 비워도 되고, 없는 글은 400', async () => {
  const withImg = await call('POST', postBody({ text: '', images: [PNG_1X1] }));
  assert.equal(withImg.status, 201);
  const id1 = withImg.json.post.id;

  const clearText = await call('PATCH', { id: id1, text: '   ' });
  assert.equal(clearText.status, 200);
  assert.equal(clearText.json.post.text, '');
  assert.equal(clearText.json.post.images.length, 1);

  // 이미지가 있는 글에서 text·images 를 모두 비우려 하면 400
  const bothEmpty = await call('PATCH', { id: id1, text: '', images: [] });
  assert.equal(bothEmpty.status, 400);
  assert.equal(bothEmpty.json.error, 'VALIDATION_ERROR');

  const textOnly = await call('POST', postBody({ text: '텍스트만' }));
  const id2 = textOnly.json.post.id;
  const emptyText = await call('PATCH', { id: id2, text: '' });
  assert.equal(emptyText.status, 400);
  assert.ok(emptyText.json.details.text);
});

test('하위 호환: images 필드가 없는 기존 글(뮤과장)도 정상 읽힘 (Redis 저장소 모킹)', async () => {
  const legacyPost = {
    id: 'p_legacy_1',
    author: '뮤과장',
    type: '보고',
    target: '@뮤과장',
    text: '이미지 기능 이전에 저장된 글',
    done: false,
    createdAt: '2026-12-18T01:00:00.000Z',
    updatedAt: null,
    doneAt: null,
  };
  const stored = {};
  const originalFetch = global.fetch;
  process.env.KV_REST_API_URL = 'https://mock-redis.example';
  process.env.KV_REST_API_TOKEN = 'mock-token';

  global.fetch = async (_url, init) => {
    const command = JSON.parse(init.body);
    const [name] = command;
    let result = null;
    if (name === 'HGETALL') {
      result = Object.entries(stored).flat();
    } else if (name === 'HGET') {
      result = stored[command[2]] === undefined ? null : stored[command[2]];
    } else if (name === 'HSET') {
      stored[command[2]] = command[3];
      result = 1;
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result }),
    };
  };

  try {
    stored[legacyPost.id] = JSON.stringify(legacyPost);

    const list = await call('GET');
    assert.equal(list.status, 200);
    assert.equal(list.json.storage, 'redis');
    assert.equal(list.json.posts.length, 1);
    const got = list.json.posts[0];
    assert.equal(got.author, '뮤대리');
    assert.equal(got.target, '@뮤대리');
    assert.deepEqual(got.images, []);

    // 기존 글에 이미지를 덧붙이는 PATCH
    const patched = await call('PATCH', { id: legacyPost.id, images: [{ name: 'add.png', dataUrl: PNG_1X1 }] });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.post.author, '뮤대리');
    assert.equal(patched.json.post.images.length, 1);
    assert.equal(patched.json.post.images[0].name, 'add.png');
    const saved = JSON.parse(stored[legacyPost.id]);
    assert.equal(saved.images.length, 1);
    assert.equal(saved.text, legacyPost.text);
  } finally {
    global.fetch = originalFetch;
    delete process.env.KV_REST_API_URL;
    delete process.env.KV_REST_API_TOKEN;
  }
});
