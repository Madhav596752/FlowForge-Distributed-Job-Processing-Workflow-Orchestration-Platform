/* global __ENV, __VU, __ITER */
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:3100';
const API_KEY = __ENV.API_KEY;

export const options = {
  scenarios: {
    steady_load: {
      executor: 'constant-arrival-rate',
      rate: 100,
      timeUnit: '1s',
      duration: '15s',
      preAllocatedVUs: 25,
      maxVUs: 80,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

const JOB_TYPES = ['send_email', 'generate_report', 'resize_image'];
const PRIORITIES = ['high', 'normal', 'low'];

export default function () {
  const idx = __VU * 100000 + __ITER;
  const payload = JSON.stringify({
    type: JOB_TYPES[idx % JOB_TYPES.length],
    queue: 'default',
    priority: PRIORITIES[idx % PRIORITIES.length],
    max_attempts: 3,
    payload: {
      bench: 'steady',
      iter: idx,
      durationMs: 5,
      failureRate: 0,
    },
  });

  const res = http.post(`${BASE_URL}/jobs`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': API_KEY,
    },
  });

  check(res, {
    'status is 202': (r) => r.status === 202,
  });
}
