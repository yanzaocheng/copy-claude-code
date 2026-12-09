import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { LiveFeed } from '../src/remote/live.js';

class Viewer extends EventEmitter {
  frames = [];
  writeHead() {}
  write(s) { if (s.startsWith('data: ')) this.frames.push(JSON.parse(s.slice(6))); }
  end() { this.emit('close'); }
}

test('an attaching viewer never replays text already included in its snapshot', () => {
  let tokens = 0;
  const feed = new LiveFeed({ seed: () => [], status: () => ({ tokens }) });
  try {
    const a = new Viewer(), b = new Viewer(); feed.attach(a);
    feed.emit({ t: 'start', kind: 'text' }); feed.flush();
    feed.emit({ t: 'delta', text: 'first' }); tokens++; feed.attach(b);
    assert.equal(b.frames[0].items[0].text, 'first');
    feed.emit({ t: 'delta', text: ' second' }); feed.flush(); feed.checkStatus();
    const deltas = v => v.frames.flatMap(f => (f.events || []).filter(e => e.t === 'delta').map(e => e.text)).join('');
    assert.equal(deltas(a), 'first second'); assert.equal(deltas(b), ' second');
    assert.equal(a.frames.at(-1).status.tokens, 1); // a new subscriber didn't mask a pending change from a
  } finally { feed.close(); }
});

test('routine text and progress flushes update the transcript without repeatedly building status', () => {
  let builds = 0, tokens = 0;
  const feed = new LiveFeed({ seed: () => [], status: () => { builds++; return { tokens }; } });
  try {
    const viewer = new Viewer(); feed.attach(viewer);
    feed.emit({ t: 'tool', id: 'tool', head: 'test' }); feed.emit({ t: 'start', kind: 'text' }); feed.flush();
    const before = builds;
    for (let n = 0; n < 10; n++) { tokens++; feed.toolProgress('tool', { progress: String(n) }); feed.emit({ t: 'delta', text: 'a' }); feed.flush(); }
    assert.equal(builds, before);
    assert.equal(viewer.frames.at(-1).events.at(-1).text, '9');
    feed.checkStatus(); assert.equal(viewer.frames.at(-1).status.tokens, 10);
    tokens++; feed.emit({ t: 'stop' }); feed.flush(); assert.equal(viewer.frames.at(-1).status.tokens, 11);
  } finally { feed.close(); }
});
