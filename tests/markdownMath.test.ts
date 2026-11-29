import { describe, expect, it } from 'vitest';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { renderToStaticMarkup } from 'react-dom/server';
import { MATH_REMARK_PLUGINS } from '@/app/markdownMath';

// Chat math (app/markdownMath.ts): what becomes a formula, and — the part a
// regression would hurt — what must stay the text it always was.
const html = (md: string) => renderToStaticMarkup(ReactMarkdown({
  children: md, remarkPlugins: [remarkGfm, ...MATH_REMARK_PLUGINS],
}));
const inline = (tex: string) => `<code class="language-math math-inline">${tex}</code>`;
const display = (tex: string) => `<code class="language-math math-display">${tex}</code>`;

describe('chat math delimiters', () => {
  it('turns \\(…\\), \\[…\\] and $$ into formulas, with the TeX intact', () => {
    expect(html(String.raw`pour \(n\ge6\) et \(m>0\), le nombre \(\left|2^{\,2^n-1}-1-2^m\right|\)`)).toBe(
      `<p>pour ${inline(String.raw`n\ge6`)} et ${inline('m&gt;0')}, le nombre ${inline(String.raw`\left|2^{\,2^n-1}-1-2^m\right|`)}</p>`);
    expect(html(String.raw`\[ a_1 + b \]`)).toBe(`<p>${display(String.raw` a_1 + b `)}</p>`);
    expect(html('\\[\n2^{n}\n\\]')).toBe(`<p>${display('\n2^{n}\n')}</p>`);
    expect(html(String.raw`a \(x \\ y\) b`)).toBe(`<p>a ${inline(String.raw`x \\ y`)} b</p>`);
    expect(html('cost $$x^2$$ here')).toBe(`<p>cost ${inline('x^2')} here</p>`);
    expect(html('$$\nE = mc^2\n$$')).toBe(`<pre>${display('E = mc^2')}</pre>`);
  });

  it('leaves dollars, escapes, code and hard breaks as they were', () => {
    expect(html('It costs $5 and $10, see $FOO/$BAR')).toBe('<p>It costs $5 and $10, see $FOO/$BAR</p>');
    expect(html(String.raw`\[WIP\] \[1\] \(open`)).toBe('<p>[WIP] [1] (open</p>');
    expect(html(String.raw`\(\)`)).toBe('<p>()</p>');
    expect(html(String.raw`\\(x\\)`)).toBe(String.raw`<p>\(x\)</p>`);
    expect(html(String.raw`\[link\](https://a.b)`)).toBe('<p>[link](<a href="https://a.b">https://a.b</a>)</p>');
    expect(html('run `\\(x\\)` and `$$`')).toBe(String.raw`<p>run <code>\(x\)</code> and <code>$$</code></p>`);
    expect(html('```sh\necho $$ \\(x\\)\n```')).toBe('<pre><code class="language-sh">echo $$ \\(x\\)\n</code></pre>');
    expect(html('line\\\nnext')).toBe('<p>line<br/>\nnext</p>');
  });
});
