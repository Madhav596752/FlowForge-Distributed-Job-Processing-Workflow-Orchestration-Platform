/* global __ENV, __VU, __ITER */
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://host.docker.internal:3100';
const API_KEY = __ENV.API_KEY;

export const options = {
  scenarios: {
    immediate_jobs: {
      executor: 'constant-arrival-rate',
      rate: 70,
      timeUnit: '1s',
      duration: '15s',
      preAllocatedVUs: 20,
      maxVUs: 50,
      exec: 'runImmediate',
    },
    delayed_jobs: {
      executor: 'constant-arrival-rate',
      rate: 20,
      timeUnit: '1s',
      duration: '15s',
      preAllocatedVUs: 10,
      maxVUs: 30,
      exec: 'runDelayed',
    },
    cron_schedules: {
      executor: 'constant-arrival-rate',
      rate: 5,
      timeUnit: '1s',
      duration: '15s',
      preAllocatedVUs: 5,
      maxVUs: 15,
      exec: 'runCron',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

function postJson(path, body) {
  return http.post(`${BASE_URL}${path}`, JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': API_KEY,
    },
  });
}

export function runImmediate() {
  const res = postJson('/jobs', {
    type: 'send_email',
    queue: 'default',
    priority: 'normal',
    payload: { bench: 'mixed-immediate', durationMs: 5, failureRate: 0 },
  });
  check(res, { 'immediate 202': (r) => r.status === 202 });
}

export function runDelayed() {
  const runAt = new Date(Date.now() + 2000).toISOString();
  const res = postJson('/jobs', {
    type: 'generate_report',
    queue: 'default',
    priority: 'normal',
    run_at: runAt,
    payload: { bench: 'mixed-delayed', durationMs: 5, failureRate: 0 },
  });
  check(res, { 'delayed 202': (r) => r.status === 202 });
}

export function runCron() {
  const name = `bench-cron-${__VU}-${__ITER}-${Date.now()}`;
  const res = postJson('/schedules', {
    name,
    job_type: 'resize_image',
    queue: 'default',
    cron_expr: '* * * * *',
    timezone: 'UTC',
    misfire_policy: 'skip',
    payload: { bench: 'mixed-cron', durationMs: 5, failureRate: 0 },
  });
  check(res, { 'cron 201': (r) => r.status === 201 });
}
