/**
 * @vitest-environment happy-dom
 */
import { mount } from '@vue/test-utils';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { CORE_EDITION, type DecodedRun } from '../../../src/types.js';
import FilterBar, { type FilterState } from './FilterBar.vue';

const run = (id: number, extra: Partial<DecodedRun> = {}): DecodedRun => ({
  repo: 'o/PrestaShop',
  owner: 'o',
  run_id: id,
  run_attempt: 1,
  workflow: 'ui_tests.yml',
  status: 'completed',
  created_at: '2026-12-20T10:00:00Z',
  html_url: `https://github.com/o/PrestaShop/actions/runs/${id}`,
  is_security: false,
  aborted: false,
  pr_number: null,
  db: 'mysql',
  branch_key: '9.2.x',
  branch_key_source: 'resolved-log',
  event: 'workflow_dispatch',
  executions: [],
  ...extra,
});

const state = (): FilterState => ({
  branchKey: '',
  window: '90',
  db: '',
  owner: '',
  workflow: '',
  edition: CORE_EDITION,
  event: '',
  campaign: '',
  includeSecurity: false,
  from: '',
  to: '',
});

const options = (wrapper: ReturnType<typeof mount>, id: string): string[] =>
  wrapper.findAll(`#${id} option`).map((o) => o.text());

test('with the runs of the core alone, nothing asks about editions or what started a run', () => {
  const wrapper = mount(FilterBar, { props: { runs: [run(1), run(2)], modelValue: state() } });

  assert.equal(wrapper.find('#f-edition').exists(), false);
  assert.equal(wrapper.find('#f-event').exists(), false);
});

const MIXED = [
  run(1),
  run(2, { owner: 'acme', edition: 'classic', event: 'schedule' }),
  run(3, { owner: 'acme', edition: 'classic', event: 'pull_request' }),
];

test('an edition adds its filter, with the open source core first', () => {
  const wrapper = mount(FilterBar, { props: { runs: MIXED, modelValue: state() } });

  assert.deepEqual(options(wrapper, 'f-edition'), ['Open source', 'Classic', 'All']);
  assert.equal((wrapper.find('#f-edition').element as HTMLSelectElement).value, CORE_EDITION);
});

test('the other choices are those of the edition in view', async () => {
  const model = state();
  const wrapper = mount(FilterBar, {
    props: { runs: MIXED, modelValue: model, 'onUpdate:modelValue': (value: FilterState) => wrapper.setProps({ modelValue: value }) },
  });

  assert.equal(options(wrapper, 'f-owner').includes('acme'), false);
  assert.equal(wrapper.find('#f-event').exists(), false);

  model.owner = 'o';
  await wrapper.setProps({ modelValue: { ...model, edition: 'classic' } });

  assert.deepEqual(options(wrapper, 'f-owner').filter((o) => o !== 'All'), ['acme']);
  assert.deepEqual(options(wrapper, 'f-event'), ['All', 'Pull request', 'Nightly']);
  assert.equal(wrapper.props('modelValue').owner, '', 'an owner of the other edition is dropped');
});

test('a version or a database is kept across editions only when the new one has it', async () => {
  const runs = [
    run(1, { branch_key: '9.0.x', db: 'mariadb' }),
    run(2),
    run(3, { owner: 'acme', edition: 'classic' }),
  ];
  const model = { ...state(), branchKey: '9.0.x', db: 'mariadb' };
  const wrapper = mount(FilterBar, {
    props: { runs, modelValue: model, 'onUpdate:modelValue': (value: FilterState) => wrapper.setProps({ modelValue: value }) },
  });

  await wrapper.setProps({ modelValue: { ...model, edition: 'classic' } });
  // Classic has neither: left selected, they would show no run behind two empty selects.
  assert.deepEqual([wrapper.props('modelValue').branchKey, wrapper.props('modelValue').db], ['', '']);

  await wrapper.setProps({ modelValue: { ...wrapper.props('modelValue'), branchKey: '9.2.x', db: 'mysql', edition: '' } });
  await wrapper.setProps({ modelValue: { ...wrapper.props('modelValue'), edition: 'classic' } });
  assert.deepEqual([wrapper.props('modelValue').branchKey, wrapper.props('modelValue').db], ['9.2.x', 'mysql']);
});
