import test from 'node:test';
import assert from 'node:assert/strict';
import { captureDrop, resolveDrop, pathInsertion } from '../src/web/js/composer-drop.js';

const transfer = (files, values = {}) => ({ files, getData: (type) => values[type] || '' });
const file = (name, type = '') => ({ name, type, size: 42, lastModified: 101, arrayBuffer() { assert.fail('do not read application/image bytes for a path'); } });

test('explicit file URLs and absolute pasted paths, not web links or fakepath', async () => {
  const dt = transfer([], { 'text/uri-list': '# paths\r\nfile:///C:/Program%20Files/%E6%B5%8B%E8%AF%95.exe\r\nfile:///home/dev/My%20App' });
  const data = captureDrop(dt); dt.getData = () => { throw Error('event has ended'); };
  assert.deepEqual((await resolveDrop(data)).paths, ['C:\\Program Files\\测试.exe', '/home/dev/My App']);
  assert.deepEqual(captureDrop(transfer([], { 'text/plain': '"D:\\My Apps\\one.exe"' })).paths, ['D:\\My Apps\\one.exe']);
  for (const text of ['https://example.org/a.exe', 'C:\\fakepath\\one.exe', 'one.exe', 'file:///C:/not%2Fa%2Fname', 'ordinary text']) {
    assert.equal(captureDrop(transfer([], { 'text/plain': text })), null);
  }
});

test('mixed drops preserve image attachments and path order; only unresolved metadata reaches the helper', async () => {
  const img = file('capture.png','image/png'), a = file('绘图.exe'), b = file('Next.exe');
  const data = captureDrop(transfer([a, img, b], { 'text/uri-list':'file:///D:/Desk/Next.exe\nfile:///D:/Desk/capture.png' }));
  const dropped = await resolveDrop(data, async (asked) => {
    assert.deepEqual(asked, [{ name: '绘图.exe', size: 42, lastModified: 101 }]);
    return ['C:\\Program Files\\绘图.exe'];
  });
  assert.deepEqual(dropped, { paths:['C:\\Program Files\\绘图.exe', 'D:\\Desk\\Next.exe'], images: [img], missing:0, skipped:0 });
  assert.deepEqual((await resolveDrop(data)).paths, ['D:\\Desk\\Next.exe']); // a remote viewer never looks up its files on the server
});

test('ambiguous/full paths, failed helpers and too many files are not invented or silently discarded', async () => {
  const exe = file('App.exe'), ambiguous = captureDrop(transfer([exe], {'text/uri-list':'file:///D:/one/App.exe\nfile:///D:/two/App.exe'}));
  assert.equal((await resolveDrop(ambiguous, async () => { throw Error('unavailable'); })).missing, 1);
  assert.deepEqual((await resolveDrop(ambiguous, async () => ['App.exe'])).paths, []);
  const many = await resolveDrop(captureDrop(transfer(Array(18).fill(exe))));
  assert.equal(many.missing, 16); assert.equal(many.skipped, 2);
});

test('text insertion adds quotes/spaces only as needed and respects the selection', () => {
  const paths = ['C:\\Program Files\\Demo.exe', 'D:\\two.exe'];
  assert.equal(pathInsertion('看一下旧路径然后继续',3,6,paths),' "C:\\Program Files\\Demo.exe" D:\\two.exe ');
  assert.equal(pathInsertion('请看 ',3,3,paths.slice(1)), 'D:\\two.exe');
  assert.equal(pathInsertion('尾',0,0,paths.slice(1)), 'D:\\two.exe ');
});
