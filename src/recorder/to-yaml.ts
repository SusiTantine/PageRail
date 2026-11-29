/** BuiltRail → rail.yaml text, in the style of the hand-written rails (small maps in flow style, notes as comments). */
import { Document, isMap, isPair, isScalar, isSeq, type Node, visit } from 'yaml';
import type { BuiltRail } from './build.js';

const FLOW_MAX = 90;

export function toYaml(built: BuiltRail, header: string[] = []): string {
  const doc = new Document(built.doc);
  const steps = doc.get('steps', true);

  visit(doc, {
    Map(_, node, path) {
      const parent = path[path.length - 1];
      // the root, its direct values (params, output …) and step items stay block style
      if (path.length <= 3 || parent === steps) return;
      // one parameter / list field per line: these are the parts authors edit most
      if (isPair(parent) && isScalar(parent.key) && ['properties', 'fields'].includes(String(parent.key.value))) return;
      if (JSON.stringify(node.toJSON()).length <= FLOW_MAX) node.flow = true;
    },
    Seq(_, node) {
      if (node !== steps && node.items.every((i) => isScalar(i))) node.flow = true;
    },
  });

  if (isSeq(steps)) {
    built.stepNotes.forEach((ns, i) => {
      const item = steps.items[i] as Node | undefined;
      if (ns.length && isMap(item)) item.commentBefore = ns.map((n) => ` TODO: ${n}`).join('\n');
    });
  }
  const top = [...header, ...built.notes.map((n) => `TODO: ${n}`)];
  if (top.length) doc.commentBefore = top.map((l) => ` ${l}`).join('\n');
  return doc.toString({ lineWidth: 0 });
}
