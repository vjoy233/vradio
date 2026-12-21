// README 双语结构门（L0）：README.md 为中文基准，README.en.md 须保持逐行结构、代码围栏语言与链接集合一致。
// 允许译文改写文案与标题锚点，但语言切换必须互通，文件/外部链接目标须对齐；行尾 CRLF/LF 不作约束。
const assert = require('assert'), fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const zh = read('README.md'), en = read('README.en.md');

assert.ok(/^\s*\*\*简体中文\*\* \| \[English\]\(README\.en\.md\)\s*$/m.test(zh), 'README.md 缺少 English 切换');
assert.ok(/^\s*\[简体中文\]\(README\.md\) \| \*\*English\*\*\s*$/m.test(en), 'README.en.md 缺少中文切换');

const lines = s => s.replace(/\r?\n$/, '').split(/\r?\n/);
function shape(s) {
  let fence = false;
  return lines(s).map(raw => {
    if (/^\s*(```|~~~)/.test(raw)) {
      const m = raw.match(/^\s*(```|~~~)\s*([^\s`]*)/);
      const tag = fence ? 'fence:close' : 'fence:open:' + (m[2] || '');
      fence = !fence;
      return tag;
    }
    if (!raw.trim()) return 'blank';
    let m;
    if ((m = raw.match(/^(#{1,6})\s+/))) return 'heading:' + m[1].length;
    if ((m = raw.match(/^(\s*)[-*]\s+\[[ xX]\]\s/))) return 'task:' + Math.floor(m[1].length / 2);
    if ((m = raw.match(/^(\s*)[-*]\s+/))) return 'bullet:' + Math.floor(m[1].length / 2);
    if ((m = raw.match(/^(\s*)\d+\.\s+/))) return 'ordered:' + Math.floor(m[1].length / 2);
    if (/^\s*\|/.test(raw)) return 'table';
    if (/^\s*>/.test(raw)) return 'quote';
    return 'text';
  });
}
const zs = shape(zh), es = shape(en);
assert.strictEqual(zs.length, es.length, '两版行数不一致');
for (let i = 0; i < zs.length; i++) {
  assert.strictEqual(es[i], zs[i], `README.en.md:${i + 1} 结构 ${es[i]}，中文版为 ${zs[i]}`);
}

// 行内粗体、行内代码和链接数量也逐行对齐：文案可翻译，Markdown 强调不应额外增删。
const inlineShape = s => lines(s).map(line => [
  (line.match(/\*\*/g) || []).length,
  (line.match(/`/g) || []).length,
  (line.match(/\]\(/g) || []).length,
]);
const zi = inlineShape(zh), ei = inlineShape(en);
for (let i = 0; i < zi.length; i++) {
  assert.deepStrictEqual(ei[i], zi[i], `README.en.md:${i + 1} 行内标记数量不一致（粗体/行内代码/链接）`);
}

// 锚点随标题语言变化、语言切换互指，二者不作跨版本比较；其余文件/外部链接须逐一相同。
const links = s => Array.from(s.matchAll(/\[[^\]]*\]\(([^)]+)\)/g), m => m[1].trim())
  .filter(t => !t.startsWith('#') && t !== 'README.md' && t !== 'README.en.md')
  .map(t => t.split('#')[0]).sort();
const zl = links(zh), el = links(en);
assert.deepStrictEqual(el, zl, '两版的外部/文件链接集合不一致');
console.log(`readme-i18n: ${zs.length} 行结构与行内标记一致，${zl.length} 个链接目标一致，语言切换互通`);
