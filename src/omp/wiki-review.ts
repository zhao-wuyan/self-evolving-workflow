import { parseFrontmatter } from '../upstream/frontmatter.js';
import type { OmpCommandContext } from './contract.js';

const operations = { create: '新建', update: '更新', promote: '升为约束', retire: '停用' };
interface WikiReview {
  id: string;
  entry: string;
  operation: keyof typeof operations;
  before: string | null;
  after: string;
  review?: { relationship: string; rationale: string };
}

// 提案中的 HTML、终端控制字符和伪造的表单控件都只能作为文字显示。
function escapeText(text: string) {
  return text.replace(/\p{Cc}/gu, char => ['\n', '\r', '\t'].includes(char) ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function bodyPreview(body: string) {
  return escapeText(body.trim()).split(/\r?\n/).map(line => {
    const heading = /^#{1,6}\s+/.test(line);
    const content = line.replace(/^#{1,6}\s+/, '').replace(/^(?:-|\*) /, '• ')
      .replace(/`([^`]+)`|\*\*([^*]+)\*\*/g, (_, code, bold) => code ? `<code>${code}</code>` : `<strong>${bold}</strong>`);
    return heading ? `<strong>${content}</strong>` : content;
  }).join('<br>');
}

function changedBody(before: string, after: string) {
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let start = 0;
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++;
  let end = 0;
  while (end < Math.min(oldLines.length, newLines.length) - start && oldLines.at(-1 - end) === newLines.at(-1 - end)) end++;
  const removed = oldLines.slice(start, oldLines.length - end).join('\n');
  const added = newLines.slice(start, newLines.length - end).join('\n');
  if (!removed.trim() && !added.trim()) return '<p>正文内容相同，请核对下方的条目属性和原文格式。</p>';
  return (added && `<p><strong>更新后</strong><br>${bodyPreview(added)}</p>`) +
    (removed && `<p><strong>更新前</strong><br>${bodyPreview(removed)}</p>`);
}

// OMP 会截断 pre 的长行。行内代码允许窄窗口折行，保留长来源和完整哈希。
function sourceText(content: string) {
  return `<p><code>${escapeText(content).replace(/\r?\n/g, '<br>')}</code></p>`;
}

export async function confirmWikiChange(ui: OmpCommandContext['ui'], root: string, change: WikiReview, signal?: AbortSignal) {
  const { before, after, entry, id, operation, review } = change;
  if (!ui.formDialog) {
    ui.notify(`变更前\n${before ?? '（新建）'}\n变更后\n${after}`, 'info');
    return ui.confirm('确认将这项变更写入项目 Wiki？', [root, `${operation} ${entry}`, id,
      ...(review ? [review.relationship] : [])].join('\n'));
  }

  const { frontmatter: meta, body } = parseFrontmatter(after);
  const previous = before === null ? undefined : parseFrontmatter(before).body;
  const scope = Array.isArray(meta.scope) ? meta.scope.map(item => item === 'project' ? '当前项目' : item).join('、') : '';
  const summary = [meta.mode === 'constraint' ? '约束' : '参考', scope, meta.status === 'deprecated' ? '已停用' : '',
    `${meta.sources?.length ?? 0} 条来源`].filter(Boolean).join('  ·  ');
  // 表单会自动滚到首个控件。让标题、审批目标和正文开头都留在首屏。
  const sections = [
    `<h2>${operations[operation]} · ${escapeText(meta.title ?? entry)}</h2>`,
    `<p>${escapeText(summary)}<br><code>${escapeText(root)}</code> · <code>${escapeText(entry)}</code></p>`,
    `<label>审批操作<select name="approve"><option value="cancel" selected>取消，保留提案</option>` +
      `<option value="${id}">确认写入项目 Wiki</option></select></label>`,
  ];
  if (review) sections.push(`<p><mark>${escapeText(review.relationship)}</mark> ${escapeText(review.rationale)}</p>`);
  sections.push(previous === undefined ? `<p>${bodyPreview(body)}</p>` : changedBody(previous, body),
    `<h3>完整原文与来源</h3><p>变更 ID　<code>${id}</code></p>`);
  if (before !== null) sections.push('<h4>变更前</h4>', sourceText(before), '<h4>变更后</h4>');
  sections.push(sourceText(after));
  const answer = await ui.formDialog(`<form>${sections.join('')}</form>`, { signal });
  return !answer?.timedOut && answer?.data.approve === id;
}
