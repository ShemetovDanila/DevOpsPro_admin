import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  vus: 30,
  duration: '30s',
};

export default function () {
  const res = http.get('http://127.0.0.1:18080/');
  check(res, { 'status 200': (r) => r.status === 200 });
  sleep(0.05);
}