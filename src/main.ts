import { Plugin } from 'obsidian';
import { ViewPlugin, Decoration, EditorView, ViewUpdate, DecorationSet } from '@codemirror/view';
import { RangeSetBuilder, Text, type Range } from '@codemirror/state';
import { cellLevels, LEVEL_COLORS } from './table_levels';

interface Pattern {
  re: () => RegExp;
  cls: string;
}

const PATTERNS: Pattern[] = [
  { re: () => /^;.*|^\/\/.*/, cls: 'nnyj-comment' },
  { re: () => /^[^|[\]:=*]+:(?!\\)(?!\/)/, cls: 'nnyj-colon' },
  { re: () => /[^`'"|:=*]*?:(?=\s)/g, cls: 'nnyj-colon' },
  { re: () => /(-+>|<-+)/g, cls: 'nnyj-arrow' },
  { re: () => /\([^)]*\)/g, cls: 'nnyj-bracket' },
];

function inlineCodeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const re = /`[^`]+`/g;
  let m;
  while ((m = re.exec(text)) !== null)
    ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

function overlapsCode(from: number, to: number, codeRanges: [number, number][]): boolean {
  return codeRanges.some(([a, b]) => from < b && to > a);
}

function fencedCodeRanges(doc: Text): [number, number][] {
  const ranges: [number, number][] = [];
  let inside = false, start = 0;
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (/^```/.test(line.text)) {
      if (inside) {
        ranges.push([start, line.to]);
        inside = false;
      } else {
        start = line.from;
        inside = true;
      }
    }
  }
  return ranges;
}

// Unclosed comment runs to doc end, like CommonMark.
function htmlCommentRanges(doc: Text, fenced: [number, number][]): [number, number][] {
  const ranges: [number, number][] = [];
  const re = /<!--[\s\S]*?(?:-->|$(?![\s\S]))/g;
  const text = doc.toString();
  let m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    if (fenced.some(([a, b]) => start >= a && start < b)) {
      re.lastIndex = start + 4;
      continue;
    }
    ranges.push([start, start + m[0].length]);
  }
  return ranges;
}

interface Match {
  from: number;
  to: number;
  cls: string;
}

function buildDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const fenced = fencedCodeRanges(doc);
  const comments = htmlCommentRanges(doc, fenced);
  const matches: Match[] = [];

  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;

      if (fenced.some(([a, b]) => line.from >= a && line.to <= b)) continue;

      const text = line.text;
      const codes = inlineCodeRanges(text);

      for (const { re, cls } of PATTERNS) {
        const regex = re();
        regex.lastIndex = 0;
        let m;
        while ((m = regex.exec(text)) !== null) {
          const mFrom = m.index;
          const mTo = m.index + m[0].length;
          if (!overlapsCode(mFrom, mTo, codes) && !overlapsCode(line.from + mFrom, line.from + mTo, comments))
            matches.push({ from: line.from + mFrom, to: line.from + mTo, cls });
          if (!regex.global) break;
        }
      }
    }
  }

  matches.sort((a, b) => a.from - b.from || a.to - b.to);

  const builder = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const { from, to, cls } of matches) {
    if (from < last) continue;
    builder.add(from, to, Decoration.mark({ class: cls }));
    last = to;
  }
  return builder.finish();
}

const LEVEL_CLASSES = LEVEL_COLORS.map((_, level) => `nnyj-level-${level}`);
const RE_ROW = /^\s*\|.*\|\s*$/;
const RE_SEP = /^\s*\|[\s:|-]+\|\s*$/;

function shadeTable(table: HTMLTableElement) {
  const [head, ...rows] = Array.from(table.rows);
  if (!head) return;
  const header = Array.from(head.cells).map(cell => cell.textContent);
  const { levels } = cellLevels(header, rows.map(row => header.map((_, col) => row.cells[col]?.textContent.trim() ?? '')));
  // toggle with force skips unchanged classes, a DOM write would retrigger CodeMirror's observer
  rows.forEach((row, k) => header.forEach((_, col) =>
    LEVEL_CLASSES.forEach((cls, level) => row.cells[col]?.classList.toggle(cls, levels[k]![col] === level))));
}

// Cell spans between unescaped pipes.
function rowCells(text: string): { from: number; to: number; text: string }[] {
  const pipes: number[] = [];
  for (let c = 0; c < text.length; c++)
    if (text[c] === '|' && text[c - 1] !== '\\') pipes.push(c);
  return pipes.slice(1).map((to, k) => ({ from: pipes[k]! + 1, to, text: text.slice(pipes[k]! + 1, to).trim() }));
}

// Shades raw Markdown tables, e.g. indented under a list item or in source mode.
function buildTableDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const fenced = fencedCodeRanges(doc);
  const ranges: Range<Decoration>[] = [];
  let i = 1;
  while (i <= doc.lines) {
    let j = i;
    while (j <= doc.lines && RE_ROW.test(doc.line(j).text)) j++;
    const first = doc.line(i);
    const isFenced = fenced.some(([a, b]) => first.from >= a && first.to <= b);
    if (j - i >= 3 && !isFenced && RE_SEP.test(doc.line(i + 1).text)) {
      const rows: { from: number; cells: ReturnType<typeof rowCells> }[] = [];
      for (let n = i + 2; n < j; n++) {
        const line = doc.line(n);
        rows.push({ from: line.from, cells: rowCells(line.text) });
      }
      const header = rowCells(first.text).map(cell => cell.text);
      const { levels } = cellLevels(header, rows.map(row => header.map((_, col) => row.cells[col]?.text ?? '')));
      rows.forEach((row, k) => header.forEach((_, col) => {
        const cell = row.cells[col];
        const level = levels[k]![col];
        if (cell && level !== undefined)
          ranges.push(Decoration.mark({ class: LEVEL_CLASSES[level]! }).range(row.from + cell.from, row.from + cell.to));
      }));
    }
    i = Math.max(j, i + 1);
  }
  return Decoration.set(ranges, true);
}

const tablePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildTableDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged) this.decorations = buildTableDecorations(update.view);
    }
  },
  { decorations: (v) => v.decorations }
);

const highlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = buildDecorations(update.view);
      else if (!update.selectionSet) return;
      // Live Preview table widgets render after this update, also when the cursor leaves a table, so shade on the next frame.
      window.requestAnimationFrame(() => update.view.dom.querySelectorAll('table').forEach(shadeTable));
    }
  },
  { decorations: (v) => v.decorations }
);

export default class NnyjSyntaxHighlight extends Plugin {
  onload() {
    const level_style = document.head.createEl('style', {
      text: LEVEL_CLASSES.map((cls, level) =>
        `.markdown-rendered td.${cls}, .markdown-source-view.mod-cm6 .cm-content .${cls} { background-color: ${LEVEL_COLORS[level]}; }`).join('\n'),
    });
    this.register(() => level_style.remove());
    this.registerEditorExtension([highlightPlugin, tablePlugin]);
    this.registerMarkdownPostProcessor(element => element.querySelectorAll('table').forEach(shadeTable));
    this.app.workspace.onLayoutReady(() => {
      const app = this.app as unknown as { commands: { commands: Record<string, { icon?: string } | undefined> } };
      const cmd = app.commands.commands['editor:save-file'];
      if (cmd && !cmd.icon) cmd.icon = 'save';
    });
  }
}
