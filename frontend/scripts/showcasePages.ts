import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Node } from 'typescript';

// 读取实际路由声明（含旧入口），避免在 Node 构建阶段加载整个 React 应用。
async function fixedRoutes(source: string) {
  const ts = await import('typescript');
  const tree = ts.createSourceFile('routes.tsx', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const paths = new Set<string>();
  function visit(node: Node, base = '') {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement : node;
      if (ts.isIdentifier(tag.tagName) && tag.tagName.text === 'Route') {
        for (const prop of tag.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== 'path') continue;
          if (!prop.initializer || !ts.isStringLiteral(prop.initializer)) throw new Error('请核对展示站路由表达式');
          const path = prop.initializer.text;
          if (/[:*]/.test(path)) return; // 参数和通配符继续使用 404.html。
          base = path.startsWith('/') ? path.slice(1) : [base, path].filter(Boolean).join('/');
          if (!base) break;
          if (!/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(base)) throw new Error('无效的展示站固定路径 ' + base);
          paths.add(base);
        }
      }
      if (ts.isJsxSelfClosingElement(node)) return;
      node.children.forEach(child => visit(child, base));
      return;
    }
    ts.forEachChild(node, child => visit(child, base));
  }
  visit(tree);
  if (paths.size === 0) throw new Error('展示站没有找到固定路由');
  return Array.from(paths);
}

export async function showcaseEntries(html: string, source: string) {
  const pages = new Map<string, string>();
  if (!html.includes('</title>')) throw new Error('展示站入口缺少标题，无法标记静态路径');
  for (const name of await fixedRoutes(source)) {
    pages.set(name + '/index.html', html.replace('</title>',
      '</title>\n    <meta name="clair-static-route" content="' + name + '" />'));
  }
  return pages;
}

export function showcasePages(): Plugin {
  return {
    name: 'clair-showcase-pages',
    apply: 'build',
    enforce: 'post',
    async generateBundle(_, bundle) {
      const index = bundle['index.html'];
      if (!index || index.type !== 'asset') throw new Error('缺少展示站首页');
      const html = typeof index.source === 'string' ? index.source : new TextDecoder().decode(index.source);
      const routes = readFileSync(resolve(__dirname, '../src/routes/index.tsx'), 'utf8');
      const pages = await showcaseEntries(html, routes);
      pages.forEach((source, fileName) => {
        if (bundle[fileName]) throw new Error('展示站固定入口与已有文件重名 ' + fileName);
        this.emitFile({ type: 'asset', fileName, source });
      });
    },
  };
}
