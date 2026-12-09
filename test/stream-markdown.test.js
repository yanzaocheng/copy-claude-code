import { test } from 'node:test';
import assert from 'node:assert/strict';

// The incremental writer uses complete renderer-produced fragments, so concatenating its live children must equal
// a full render at *every* chunk boundary (not just when the final answer is redrawn). No browser/runtime dependency.
test('append-only Markdown preserves the sealed prefix and matches a full render throughout', async () => {
  const prev = globalThis.document;
  globalThis.document = { addEventListener() {}, querySelector() { return null; } };
  let md, updateStream;
  try { ({ md, updateStream } = await import('../src/web/js/markdown.js')); }
  finally { if (prev === undefined) delete globalThis.document; else globalThis.document = prev; }
  const children = [];
  const box = {
    get lastChild() { return children.at(-1) || null; },
    replaceChildren() { children.length = 0; },
    insertAdjacentHTML(where, html) {
      assert.equal(where, 'beforeend');
      if (html) children.push({ html, remove() { assert.equal(children.pop(), this); } });
    },
  };
  let text = '第一段 **bold**\r\n\r\n';
  updateStream(box, text); const first = children[0];
  const rest = '# heading\n\n| key | value |\n|---|---|\n| 一 | 二 |\n\n````js\ncode\n\n```\nmore\n````\n\n~~~\n\nbody\n~~~\n \n- a\n- b\n> 引用\n\n`/effort low` [link](https://example.test) <span>escaped</span>\n\n末尾';
  for (const char of rest) {
    text += char; updateStream(box, text);
    assert.equal(children.map(n => n.html).join(''), md(text));
    assert.equal(first, children[0]);
  }
});
