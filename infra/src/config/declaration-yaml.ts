import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Document,
  type Node,
  type YAMLMap,
} from 'yaml';
import type { Declaration, Service } from './declaration.ts';
import { WorkspaceEditError } from './workspace-files.ts';

function unsafe(): never {
  throw new WorkspaceEditError('无法安全修改部署声明，请手动编辑配置文件。');
}

function editSection(
  text: string,
  section: 'targets' | 'services',
  edit: (map: YAMLMap, doc: Document) => void,
): string {
  // 与 parseConfig 一样区分 001 和 1；编辑时不支持别名键，可以直接使用 stringKeys。
  const doc = parseDocument(text, { stringKeys: true, prettyErrors: false });
  if (doc.errors.length || !isMap(doc.contents)) unsafe();
  // 允许库调整注释位置，但不能在删除节点时静默丢弃备注。
  const annotated = new Set<Node>();
  visit(doc, {
    Node(_, node) {
      if (isAlias(node) || node.anchor || node.tag) unsafe();
      if (node.comment || node.commentBefore) annotated.add(node);
    },
  });
  const map = doc.get(section);
  if (!isMap(map)) unsafe();
  if (!map.items.length) map.flow = false;
  edit(map, doc);
  if (annotated.size) {
    visit(doc, {
      Node(_, node) {
        annotated.delete(node);
      },
    });
    if (annotated.size) unsafe();
  }
  try {
    const yaml = doc.toString({ lineWidth: 0 });
    return text.includes('\r\n') ? yaml.replaceAll('\n', '\r\n') : yaml;
  } catch {
    unsafe();
  }
}

export function editTargets(text: string, alias: string, kind: 'add' | 'remove'): string {
  return editSection(text, 'targets', (targets, doc) => {
    if (kind === 'add') {
      if (targets.has(alias)) unsafe();
      targets.set(alias, doc.createNode([]));
    } else {
      const entries = targets.get(alias);
      if (!isSeq(entries) || entries.items.length) unsafe();
      targets.delete(alias);
    }
  });
}

type Binding = Declaration['targets'][string][number];

export function editBinding(
  text: string,
  target: string,
  index: number,
  binding: Binding | undefined,
): string {
  return editSection(text, 'targets', (targets, doc) => {
    const seq = targets.get(target);
    if (!isSeq(seq)) unsafe();
    if (index === -1 && binding !== undefined) {
      if (!seq.items.length) seq.flow = false;
      seq.add(doc.createNode(binding));
      return;
    }
    if (!seq.has(index)) unsafe();
    if (binding === undefined) seq.delete(index);
    else seq.set(index, updateNode(doc, seq.items[index], binding));
  });
}

export function editService(text: string, name: string, service: Service | undefined): string {
  return editSection(text, 'services', (services, doc) => {
    const node = services.get(name);
    if (services.has(name) && !isMap(node)) unsafe();
    if (!service) {
      if (!services.delete(name)) unsafe();
      return;
    }
    const { use, config } = service;
    const fields = Object.keys(config).length ? { use, config } : { use };
    services.set(name, updateNode(doc, node, fields));
  });
}

// 复用已有节点，保留字段顺序、注释和标量引号样式。
function updateNode(doc: Document, node: unknown, value: unknown): unknown {
  if (isMap(node) && value && typeof value === 'object' && !Array.isArray(value)) {
    node.items = node.items.filter(
      ({ key }) => isScalar(key) && Object.hasOwn(value, String(key.value)),
    );
    for (const [key, next] of Object.entries(value))
      node.set(key, updateNode(doc, node.get(key, true), next));
    return node;
  }
  if (isSeq(node) && Array.isArray(value)) {
    node.items = value.map((next, index) => updateNode(doc, node.items[index], next));
    return node;
  }
  if (isScalar(node) && typeof value === typeof node.value) {
    node.value = value;
    return node;
  }
  return doc.createNode(value, { aliasDuplicateObjects: false });
}
