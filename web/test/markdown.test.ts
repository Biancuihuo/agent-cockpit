// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { localFilePath, renderMarkdown } from '../src/lib/markdown';
import { toolKeyArg, toolLabel } from '../src/lib/tools';
import { errorText } from '../src/lib/errors';

describe('markdown', () => {
  it('sanitises, opens links in a new tab and adds a copy button to code blocks', () => {
    const html = renderMarkdown('[官网](https://example.com) <script>alert(1)</script><img src=x onerror=alert(1)>\n\n```js\nconst a = 1 < 2;\n```');
    const div = document.createElement('div');
    div.innerHTML = html;
    const a = div.querySelector('a')!;
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toContain('noopener');
    expect(div.querySelector('script')).toBeNull();
    expect(div.querySelector('img')?.getAttribute('onerror')).toBeNull();
    expect(div.querySelector('.code-block button[data-copy]')?.textContent).toBe('复制');
    expect(div.querySelector('pre code')?.textContent).toBe('const a = 1 < 2;');
  });

  it('renders GFM tables', () => {
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown('| a | b |\n| - | - |\n| 1 | 2 |');
    expect(div.querySelectorAll('td')).toHaveLength(2);
  });

  it('turns Mac file links into in-place file links instead of page navigations', () => {
    const file = '/Users/demo/Library/Caches/AgentCockpit/2026-10-27-demo/out/1_preview.png';
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown(`[正对栏杆看左半段](<${file}>) 和 [官网](https://example.com) ![图](${encodeURI(file)})`);
    const [fileLink, webLink] = Array.from(div.querySelectorAll('a'));
    expect(fileLink.getAttribute('data-file-path')).toBe(file);
    expect(fileLink.getAttribute('href')).toBe(`/api/v2/files/content?path=${encodeURIComponent(file)}`);
    expect(fileLink.hasAttribute('target')).toBe(false);
    expect(webLink.hasAttribute('data-file-path')).toBe(false);
    expect(webLink.getAttribute('target')).toBe('_blank');
    const img = div.querySelector('img')!;
    expect(img.getAttribute('data-file-path')).toBe(file);
    expect(img.getAttribute('src')).toBe(`/api/v2/files/content?path=${encodeURIComponent(file)}`);
  });

  it('keeps Antigravity file:// links (and literal % folder names like 3-1%Male) clickable while stripping unsafe schemes', () => {
    const brain = '/Users/demo/.gemini/antigravity/brain/14513f01-c7d8-46ac-ae6f-f4ba632802ad/report.md';
    const work = '/Users/demo/workspace/reports/2026-11-22_analysis.md';
    const div = document.createElement('div');
    div.innerHTML = renderMarkdown(
      `[报告A](file://${brain}) 和 [报告B](file://${work}#L10-L20) 和 [越权](file:///etc/passwd) 和 <a href="javascript:alert(1)" data-file-path="/Users/x/a.md">坏</a>`,
    );
    const [a1, a2, a3, a4] = Array.from(div.querySelectorAll('a'));
    expect(a1.getAttribute('data-file-path')).toBe(brain);
    expect(a1.getAttribute('href')).toBe(`/api/v2/files/content?path=${encodeURIComponent(brain)}`);
    expect(a1.hasAttribute('target')).toBe(false);
    expect(a2.getAttribute('data-file-path')).toBe(work);
    expect(a2.getAttribute('href')).toBe(`/api/v2/files/content?path=${encodeURIComponent(work)}`);
    expect(a3.getAttribute('href')).toBeNull();
    expect(a3.getAttribute('data-file-path')).toBeNull();
    expect(a4.getAttribute('href')).toBeNull();
    expect(a4.getAttribute('data-file-path')).toBeNull();
  });

  it('recognises Mac paths but leaves web links, anchors and site paths alone', () => {
    expect(localFilePath('src/lib/api.ts#L74')).toBe('src/lib/api.ts');
    expect(localFilePath('6-Output/a%20b.md')).toBe('6-Output/a b.md');
    expect(localFilePath('/Users/x/Desktop/Claude/a.ts:12:3')).toBe('/Users/x/Desktop/Claude/a.ts');
    expect(localFilePath('file:///Users/x/a.png')).toBe('/Users/x/a.png');
    expect(localFilePath('https://example.com/a.png')).toBeNull();
    expect(localFilePath('mailto:a@b.c')).toBeNull();
    expect(localFilePath('#section')).toBeNull();
    expect(localFilePath('/new')).toBeNull();
    expect(localFilePath('//cdn.example.com/a.png')).toBeNull();
    expect(localFilePath('README')).toBeNull();
  });
});

describe('tool labels & errors', () => {
  it('maps employee_mac tools to Chinese labels and key arguments', () => {
    expect(toolLabel('mcp__employee_mac__run_command').label).toBe('运行命令');
    expect(toolLabel('mcp__employee_mac__read_image').label).toBe('查看图片');
    expect(toolLabel('mcp__employee_mac__device_info').label).toBe('查看电脑信息');
    expect(toolKeyArg('mcp__employee_mac__run_command', { command: 'ls  -la\n~' })).toBe('ls -la ~');
    expect(toolKeyArg('mcp__employee_mac__read_file', { path: 'a/b.txt' })).toBe('a/b.txt');
  });

  it('maps protocol error codes to Chinese copy', () => {
    expect(errorText('RUN_FAILED', 'boom')).toBe('任务出错了：boom');
    expect(errorText('UPLOAD_TOO_LARGE', undefined, 20 * 1024 * 1024)).toBe('文件太大（上限 20 MB）。');
    expect(errorText('AUTH_EXPIRED')).toBe('这轮对话的登录凭据已失效。请在当前对话继续；若仍失败，请联系管理员。');
    expect(errorText('AUTH_UNAVAILABLE')).toBe('公司的 Claude 登录暂时不可用，请联系管理员。');
  });
});
