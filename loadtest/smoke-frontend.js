import http from 'k6/http';
import { check } from 'k6';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:30080';
const RPS  = Number(__ENV.RPS || 200);      // 200 rps * 30s ≈ 6000 запросов
const DUR  = __ENV.DURATION || '30s';

export const options = {
  scenarios: {
    read_load: {
      executor: 'constant-arrival-rate',
      rate: RPS,
      timeUnit: '1s',
      duration: DUR,
      preAllocatedVUs: Math.max(20, Math.ceil(RPS / 10)),
      maxVUs: Math.max(200, RPS * 2),
      gracefulStop: '10s',
    },
  },
  thresholds: {
    http_req_failed:   ['rate<0.01'],            // ≤1% ошибок
    http_req_duration: ['p(95)<500', 'p(99)<1500'],
    checks:            ['rate>0.99'],
  },
};

export default function () {
  const r = Math.random();
  let res;

  if (r < 0.85) {
    res = http.get(`${BASE}/api/ads`, { tags: { name: 'GET /api/ads' }, timeout: '5s' });
  } else if (r < 0.95) {
    res = http.get(
      `${BASE}/api/ads?category=${encodeURIComponent('Книги')}`,
      { tags: { name: 'GET /api/ads?category' }, timeout: '5s' }
    );
  } else {
    res = http.get(`${BASE}/`, { tags: { name: 'GET /' }, timeout: '5s' });
  }

  check(res, {
    'status 200': (x) => x.status === 200,
    'api returns json': (x) =>
      !x.url.includes('/api/') ||
      (x.headers['Content-Type'] || '').includes('application/json'),
  });
}