/**
 * @vitest-environment happy-dom
 */
import { mount } from '@vue/test-utils';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { DecodedRun } from '../../../src/types.js';
import CampaignDetail from './CampaignDetail.vue';

const failed = (id: number, extra: Partial<DecodedRun> = {}): DecodedRun => ({
  repo: 'o/PrestaShop',
  owner: 'o',
  run_id: id,
  run_attempt: 1,
  workflow: 'ui_tests.yml',
  status: 'completed',
  created_at: `2026-12-2${id}T10:00:00Z`,
  html_url: `https://github.com/o/PrestaShop/actions/runs/${id}`,
  is_security: false,
  aborted: false,
  pr_number: null,
  db: 'mysql',
  branch_key: '9.2.x',
  branch_key_source: 'resolved-log',
  executions: [{
    campaign: 'sanity',
    attempt: 1,
    conclusion: 'failure',
    started_at: `2026-12-2${id}T10:00:00Z`,
    completed_at: `2026-12-2${id}T10:10:00Z`,
    duration_s: 600,
    failure_kind: 'test',
  }],
  ...extra,
});

const rows = (runs: DecodedRun[]) =>
  mount(CampaignDetail, { props: { campaign: 'sanity', runs, columns: 5 } }).findAll('li');

test('a run without a link is listed as text, the others link to GitHub', () => {
  const [aliased, linked] = rows([
    failed(1),
    failed(2, { repo: 'classic/ui-tests', owner: 'classic', html_url: '' }),
  ]);

  assert.equal(aliased!.find('a').exists(), false);
  assert.match(aliased!.text(), /^classic #2/);
  assert.equal(linked!.find('a').attributes('href'), 'https://github.com/o/PrestaShop/actions/runs/1');
});

test('only a run of the security workflow is called a security run', () => {
  const texts = rows([
    failed(1, { pr_number: 123 }),
    failed(2),
    failed(3, { is_security: true }),
  ]).map((row) => row.text());

  assert.match(texts[0]!, /security run/);
  assert.match(texts[1]!, /no pull request/);
  assert.match(texts[2]!, /PR #123/);
});
