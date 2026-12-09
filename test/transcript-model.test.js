import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, applyBatch, hydrate } from '../src/web/js/transcript-model.js';
import { transcriptItems, snapshotItems } from '../src/remote/remote.js';
import { INTERRUPT_MESSAGE, INTERRUPT_TOOL_MESSAGE } from '../src/core/agent.js';

describe('transcript-model reducer', () => {
  it('reduces all deltas/progress in order but draws each item once, without regrouping unchanged history', () => {
    const s = hydrate([{ k: 'text', text: 'a', open: true }, { k: 'tool', id: 'tool', status: 'running', sub: [], subCount: 0 }]);
    const events = [{ t: 'delta', text: 'b' }, { t: 'progress', id: 'tool', text: '1' }, { t: 'sub', id: 'tool', head: 'head' }, { t: 'delta', text: 'c' }, { t: 'progress', id: 'tool', text: '2' }];
    const reference = hydrate(structuredClone(s.items));
    for (const e of events) applyEvent(reference, e);
    const r = applyBatch(s, events);
    assert.deepEqual(s, reference);
    assert.deepEqual([...r.dirty], s.items);
    assert.equal(r.regroup, false);
    assert.equal(applyBatch(s, [{ t: 'progress', id: 'unknown' }]).dirty.size, 0);
  });

  it('updates implicitly closed streams and regroups on appended items, completed tools or output boundaries', () => {
    const s = hydrate([]);
    const first = applyBatch(s, [{ t: 'start', kind: 'thinking' }, { t: 'delta', text: 'plan' }]);
    assert.equal(first.regroup, true);
    const second = applyBatch(s, [{ t: 'start', kind: 'text' }, { t: 'delta', text: 'answer' }, { t: 'stop' }]);
    assert.deepEqual([...second.dirty], s.items);
    assert.equal(s.items[0].open, false); assert.equal(s.items[1].open, false);
    applyBatch(s, [{ t: 'tool', id: 'a' }, { t: 'output', lines: [''] }]);
    assert.equal(applyBatch(s, [{ t: 'done', id: 'a', head: 'final', status: 'done' }]).regroup, true);
    assert.equal(applyBatch(s, [{ t: 'output', lines: ['✻ Done at 11:00'] }]).regroup, true);
  });

  it('reduces streamed text, thinking, tools, and adjacent output lines', () => {
    const state = hydrate([]);
    applyEvent(state, { t: 'user', text: 'hello' });
    applyEvent(state, { t: 'start', kind: 'thinking' });
    applyEvent(state, { t: 'delta', kind: 'thinking', text: 'plan ' });
    applyEvent(state, { t: 'delta', kind: 'thinking', text: 'step' });
    applyEvent(state, { t: 'stop' });
    applyEvent(state, { t: 'tool', id: 't1', head: 'Read a.js' });
    applyEvent(state, { t: 'progress', id: 't1', text: 'reading...' });
    applyEvent(state, { t: 'done', id: 't1', status: 'done', lines: ['ok'] });
    applyEvent(state, { t: 'start', kind: 'text' });
    applyEvent(state, { t: 'delta', kind: 'text', text: 'done!' });
    applyEvent(state, { t: 'stop' });
    applyEvent(state, { t: 'output', lines: ['line 1'] });
    applyEvent(state, { t: 'output', lines: ['line 2'] });

    assert.equal(state.items.length, 5);
    assert.deepEqual(state.items[0], { k: 'user', text: 'hello' });
    assert.equal(state.items[1].k, 'thinking');
    assert.equal(state.items[1].text, 'plan step');
    assert.equal(state.items[1].open, false);
    assert.equal(state.items[2].status, 'done');
    assert.deepEqual(state.items[2].lines, ['ok']);
    assert.equal(state.items[3].text, 'done!');
    assert.deepEqual(state.items[4].lines, ['line 1', 'line 2']);
  });
});

describe('transcriptItems & snapshotItems', () => {
  it('renders INTERRUPT_MESSAGE and INTERRUPT_TOOL_MESSAGE as output, never user bubbles', () => {
    const items = transcriptItems([
      { role: 'user', content: [{ type: 'text', text: '错别字' }] },
      { role: 'user', content: [{ type: 'text', text: INTERRUPT_MESSAGE }] },
    ]);
    assert.equal(items.length, 2);
    assert.equal(items[0].k, 'user');
    assert.equal(items[0].text, '错别字');
    assert.equal(items[1].k, 'output');
    assert.match(items[1].lines.join('\n'), /Interrupted by user/);

    const items2 = transcriptItems([
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', is_error: true, content: 'Interrupted' }, { type: 'text', text: INTERRUPT_TOOL_MESSAGE }] },
    ]);
    assert.equal(items2.filter((it) => it.k === 'user').length, 1);
    assert.equal(items2[items2.length - 1].k, 'output');
    assert.match(items2[items2.length - 1].lines.join('\n'), /Interrupted by user/);
  });

  it('strips <system-reminder> and clips huge items in snapshotItems', () => {
    const items = transcriptItems([
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>hidden</system-reminder>' }, { type: 'text', text: 'visible' }] },
    ]);
    assert.deepEqual(items, [{ k: 'user', text: 'visible' }]);

    const big = [{ k: 'text', text: 'a'.repeat(80_000) }];
    const snap = snapshotItems(big);
    assert.equal(snap.length, 1);
    assert.ok(snap[0].text.length < 70_000);
    assert.ok(snap[0].text.includes('\n…\n'));
  });
});
