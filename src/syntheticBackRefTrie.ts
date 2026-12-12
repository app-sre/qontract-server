import { Datafile, GraphQLSchemaType } from './types';

const EMPTY_DATAFILES: Datafile[] = Object.freeze([]) as Datafile[];

class TrieNode {
  public readonly value: Map<string, Set<Datafile>>;

  public readonly children: Map<string, TrieNode>;

  private arrayCache?: Map<string, Datafile[]>;

  constructor() {
    this.value = new Map();
    this.children = new Map();
  }

  insertAt(keys: string[], index: number, data: any, value: Datafile) {
    if (data == null) {
      return;
    }

    if (Array.isArray(data)) {
      for (let i = 0; i < data.length; i++) {
        this.insertAt(keys, index, data[i], value);
      }
      return;
    }

    if (typeof data !== 'object') {
      return;
    }

    if (index === keys.length) {
      const ref = data.$ref;
      if (typeof ref !== 'string') {
        return;
      }
      let values = this.value.get(ref);
      if (values === undefined) {
        values = new Set([value]);
        this.value.set(ref, values);
      } else {
        values.add(value);
      }
      this.arrayCache = undefined;
      return;
    }

    const head = keys[index];
    if (!(head in data)) {
      return;
    }
    const attrVal = data[head];
    const node = this.children.get(head);
    if (node !== undefined) {
      node.insertAt(keys, index + 1, attrVal, value);
      return;
    }

    const newNode = new TrieNode();
    newNode.insertAt(keys, index + 1, attrVal, value);
    if (newNode.children.size > 0 || newNode.value.size > 0) {
      this.children.set(head, newNode);
    }
  }

  getValueArrays(): Map<string, Datafile[]> {
    if (this.arrayCache === undefined) {
      const cache = new Map<string, Datafile[]>();
      this.value.forEach((set, path) => {
        cache.set(path, Array.from(set));
      });
      this.arrayCache = cache;
    }
    return this.arrayCache;
  }
}

export class SyntheticBackRefTrie {
  private readonly root: TrieNode;

  constructor() {
    this.root = new TrieNode();
  }

  insert(schema: string, attrs: string[], data: Datafile) {
    let schemaNode = this.root.children.get(schema);
    if (schemaNode === undefined) {
      schemaNode = new TrieNode();
      schemaNode.insertAt(attrs, 0, data, data);
      if (schemaNode.children.size > 0 || schemaNode.value.size > 0) {
        this.root.children.set(schema, schemaNode);
      }
      return;
    }
    schemaNode.insertAt(attrs, 0, data, data);
  }

  private find(schema: string, attrs: string[]): TrieNode | undefined {
    let node = this.root.children.get(schema);
    if (node === undefined) {
      return undefined;
    }

    for (let i = 0; i < attrs.length; i++) {
      node = node.children.get(attrs[i]);
      if (node === undefined) {
        return undefined;
      }
    }
    return node;
  }

  getLookupMap(
    schema: string,
    attrs: string[],
  ): Map<string, Datafile[]> | undefined {
    const node = this.find(schema, attrs);
    return node === undefined ? undefined : node.getValueArrays();
  }

  getDatafiles(schema: string, attrs: string[], path: string): Datafile[] {
    const lookupMap = this.getLookupMap(schema, attrs);
    if (lookupMap === undefined) {
      return EMPTY_DATAFILES;
    }
    return lookupMap.get(path) ?? EMPTY_DATAFILES;
  }
}

const getSyntheticFieldSubAttrsBySchema = (
  schema: GraphQLSchemaType | any[],
): Map<string, Set<string>> => {
  const syntheticFieldSubAttrs = new Map<string, Set<string>>();
  const schemaData =
    'confs' in schema && schema.confs ? schema.confs : (schema as any[]);

  for (const conf of schemaData) {
    for (const fieldInfo of conf.fields) {
      if (fieldInfo.synthetic) {
        const key = fieldInfo.synthetic.schema;
        const value = fieldInfo.synthetic.subAttr;
        const subAttrs = syntheticFieldSubAttrs.get(key);
        if (subAttrs === undefined) {
          syntheticFieldSubAttrs.set(key, new Set([value]));
        } else {
          subAttrs.add(value);
        }
      }
    }
  }
  return syntheticFieldSubAttrs;
};

export const buildSyntheticBackRefTrie = (
  datafilesBySchema: Map<string, Array<Datafile>>,
  schema: GraphQLSchemaType | any[],
): SyntheticBackRefTrie => {
  const syntheticBackRefTrie = new SyntheticBackRefTrie();
  const syntheticFieldSubAttrsBySchema =
    getSyntheticFieldSubAttrsBySchema(schema);
  syntheticFieldSubAttrsBySchema.forEach((subAttrs: Set<string>, s: string) => {
    const datafiles = datafilesBySchema.get(s);
    if (!datafiles || datafiles.length === 0) {
      return;
    }
    const splitSubAttrs = Array.from(subAttrs, (subAttr) => subAttr.split('.'));
    for (let i = 0; i < datafiles.length; i++) {
      const df = datafiles[i];
      for (let j = 0; j < splitSubAttrs.length; j++) {
        syntheticBackRefTrie.insert(s, splitSubAttrs[j], df);
      }
    }
  });
  return syntheticBackRefTrie;
};
