import {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLBoolean,
  GraphQLField,
  GraphQLFloat,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLObjectType,
  GraphQLOutputType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  OperationDefinitionNode,
  SelectionSetNode,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
} from 'graphql';
import { getArgumentValues, getVariableValues } from 'graphql/execution/values';
import * as db from './db';
import { IS_DEFAULT_RESOLVER } from './schema';

const FALLBACK = Symbol('FALLBACK');
const NULL_REF = Symbol('NULL_REF');

enum FieldKind {
  TYPENAME = 0,
  SCHEMA_FIELD = 1,
  SCALAR_STRING = 2,
  SCALAR_BOOL = 3,
  SCALAR_INT = 4,
  SCALAR_FLOAT = 5,
  SCALAR_OTHER = 6,
  OBJECT = 7,
  LIST = 8,
  INTERFACE = 9,
  CUSTOM = 10,
}

type TypeDesc =
  | {
      kind: 'leaf';
      isNonNull: boolean;
      scalarKind: 'string' | 'boolean' | 'int' | 'float' | 'other';
      type: GraphQLScalarType | any;
    }
  | { kind: 'list'; isNonNull: boolean; inner: TypeDesc }
  | { kind: 'object'; isNonNull: boolean; type: GraphQLObjectType }
  | { kind: 'interface'; isNonNull: boolean; type: GraphQLInterfaceType }
  | { kind: 'unsupported'; isNonNull: boolean };

interface CompiledField {
  kind: FieldKind;
  responseKey: string;
  fieldName: string;
  isNonNull: boolean;
  isListReturn: boolean;
  typeName?: string;
  typeDesc: TypeDesc;
  fieldDef?: GraphQLField<any, any>;
  firstNode?: FieldNode;
  hasArgs: boolean;
  staticArgs?: Record<string, any>;
  childPlan?: ObjectPlan;
  interfacePlans?: Map<string, ObjectPlan>;
  interfaceType?: GraphQLInterfaceType;
}

interface ObjectPlan {
  fields: CompiledField[];
  hasDefaultField: boolean;
}

export interface CompiledExecutionResult {
  data: Record<string, any>;
  schemas: string[];
}

type CompiledOperation = (
  variableValues: Record<string, any> | undefined,
) => CompiledExecutionResult;

const isRefFast = (obj: unknown): obj is db.Referencing => {
  if (
    obj === null ||
    typeof obj !== 'object' ||
    !Object.prototype.hasOwnProperty.call(obj, '$ref') ||
    Object.getPrototypeOf(obj) !== Object.prototype
  ) {
    return false;
  }
  let count = 0;
  for (const key in obj as Record<string, unknown>) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (++count > 1) {
        return false;
      }
    }
  }
  return count === 1;
};

const resolveRefFast = (
  bundle: db.Bundle,
  refCache: Map<string, any>,
  ref: string,
): any => {
  const cached = refCache.get(ref);
  if (cached !== undefined) {
    return cached === NULL_REF ? null : cached;
  }
  // Fast path for plain datafile refs (no JSON pointer expression)
  if (ref.indexOf('$') === -1 && ref.indexOf('#') === -1) {
    const df = bundle.datafiles.get(ref);
    if (df !== undefined) {
      refCache.set(ref, df);
      return df;
    }
  }
  const resolved = db.resolveRef(bundle, { $ref: ref });
  refCache.set(ref, resolved === null ? NULL_REF : resolved);
  return resolved;
};

const unwrapType = (t: GraphQLOutputType): TypeDesc => {
  let isNonNull = false;
  if (isNonNullType(t)) {
    isNonNull = true;
    t = t.ofType;
  }
  if (isListType(t)) {
    return { kind: 'list', isNonNull, inner: unwrapType(t.ofType) };
  }
  if (isScalarType(t) || isEnumType(t)) {
    let scalarKind: 'string' | 'boolean' | 'int' | 'float' | 'other' = 'other';
    if (t === GraphQLString) scalarKind = 'string';
    else if (t === GraphQLBoolean) scalarKind = 'boolean';
    else if (t === GraphQLInt) scalarKind = 'int';
    else if (t === GraphQLFloat) scalarKind = 'float';
    return { kind: 'leaf', isNonNull, scalarKind, type: t };
  }
  if (isObjectType(t)) {
    return { kind: 'object', isNonNull, type: t };
  }
  if (isInterfaceType(t)) {
    return { kind: 'interface', isNonNull, type: t };
  }
  return { kind: 'unsupported', isNonNull };
};

const fieldUsesVariables = (node: FieldNode): boolean => {
  if (!node.arguments || node.arguments.length === 0) {
    return false;
  }
  const visitValue = (val: any): boolean => {
    if (val.kind === Kind.VARIABLE) return true;
    if (val.kind === Kind.LIST) return val.values.some(visitValue);
    if (val.kind === Kind.OBJECT) {
      return val.fields.some((f: any) => visitValue(f.value));
    }
    return false;
  };
  return node.arguments.some((arg) => visitValue(arg.value));
};

const leafMostType = (td: TypeDesc): TypeDesc =>
  td.kind === 'list' ? leafMostType(td.inner) : td;

export const createCompiledExecutor = (
  schema: GraphQLSchema,
  bundle: db.Bundle,
) => {
  const compiledCache = new WeakMap<
    DocumentNode,
    Map<string, CompiledOperation | null>
  >();
  const refCache = new Map<string, any>();
  const jsonScalarCache = new WeakMap<object, string>();

  const compileOperation = (
    document: DocumentNode,
    operation: OperationDefinitionNode,
  ): CompiledOperation | null => {
    if (operation.operation !== 'query') {
      return null;
    }
    if (operation.directives && operation.directives.length > 0) {
      return null;
    }

    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const def of document.definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        fragments.set(def.name.value, def);
      }
    }

    const collectFields = (
      parentType: GraphQLObjectType,
      selectionSets: SelectionSetNode[],
      out: Map<string, FieldNode[]>,
    ): boolean => {
      for (let s = 0; s < selectionSets.length; s++) {
        const selections = selectionSets[s].selections;
        for (let i = 0; i < selections.length; i++) {
          const sel = selections[i];
          if (sel.directives && sel.directives.length > 0) {
            return false;
          }
          if (sel.kind === Kind.FIELD) {
            const name = sel.name.value;
            if (name === '__schema' || name === '__type') {
              return false;
            }
            const responseKey = sel.alias ? sel.alias.value : name;
            let list = out.get(responseKey);
            if (list === undefined) {
              list = [];
              out.set(responseKey, list);
            }
            list.push(sel);
          } else if (sel.kind === Kind.INLINE_FRAGMENT) {
            if (sel.typeCondition) {
              const condType = schema.getType(sel.typeCondition.name.value);
              if (!condType) continue;
              if (
                condType !== parentType &&
                !(
                  isInterfaceType(condType) &&
                  schema.isSubType(condType, parentType)
                )
              ) {
                continue;
              }
            }
            if (!collectFields(parentType, [sel.selectionSet], out)) {
              return false;
            }
          } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
            const frag = fragments.get(sel.name.value);
            if (!frag) continue;
            if (frag.directives && frag.directives.length > 0) {
              return false;
            }
            const condType = schema.getType(frag.typeCondition.name.value);
            if (
              condType !== parentType &&
              !(
                isInterfaceType(condType) &&
                schema.isSubType(condType, parentType)
              )
            ) {
              continue;
            }
            if (!collectFields(parentType, [frag.selectionSet], out)) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const queryType = schema.getQueryType();
    if (!queryType) {
      return null;
    }

    const compileObjectPlan = (
      objectType: GraphQLObjectType,
      selectionSets: SelectionSetNode[],
    ): ObjectPlan | null => {
      const fieldMap = new Map<string, FieldNode[]>();
      if (!collectFields(objectType, selectionSets, fieldMap)) {
        return null;
      }

      const typeFields = objectType.getFields();
      const fields: CompiledField[] = [];
      let hasDefaultField = false;

      for (const [responseKey, fieldNodes] of fieldMap) {
        const firstNode = fieldNodes[0];
        const fieldName = firstNode.name.value;

        if (fieldName === '__typename') {
          fields.push({
            kind: FieldKind.TYPENAME,
            responseKey,
            fieldName,
            isNonNull: true,
            isListReturn: false,
            typeName: objectType.name,
            typeDesc: {
              kind: 'leaf',
              isNonNull: true,
              scalarKind: 'string',
              type: GraphQLString,
            },
            hasArgs: false,
          });
          continue;
        }

        const fieldDef = typeFields[fieldName];
        if (!fieldDef) {
          return null;
        }

        const typeDesc = unwrapType(fieldDef.type);
        if (typeDesc.kind === 'unsupported') {
          return null;
        }

        const subSelectionSets: SelectionSetNode[] = [];
        for (let i = 0; i < fieldNodes.length; i++) {
          const ss = fieldNodes[i].selectionSet;
          if (ss) subSelectionSets.push(ss);
        }

        let childPlan: ObjectPlan | undefined;
        let interfacePlans: Map<string, ObjectPlan> | undefined;
        const target = leafMostType(typeDesc);
        if (target.kind === 'object') {
          const compiled = compileObjectPlan(target.type, subSelectionSets);
          if (!compiled) return null;
          childPlan = compiled;
        } else if (target.kind === 'interface') {
          interfacePlans = new Map<string, ObjectPlan>();
          for (const impl of schema.getPossibleTypes(target.type)) {
            const compiled = compileObjectPlan(impl, subSelectionSets);
            if (!compiled) return null;
            interfacePlans.set(impl.name, compiled);
          }
        }

        const isDefault = Boolean(
          fieldDef.resolve && (fieldDef.resolve as any)[IS_DEFAULT_RESOLVER],
        );
        const hasArgs = fieldDef.args.length > 0;
        const usesVars = hasArgs && fieldUsesVariables(firstNode);
        const staticArgs =
          hasArgs && !usesVars
            ? getArgumentValues(fieldDef, firstNode, undefined)
            : undefined;

        let kind: FieldKind;
        if (!isDefault || hasArgs) {
          kind = FieldKind.CUSTOM;
          if (isDefault) hasDefaultField = true;
        } else {
          hasDefaultField = true;
          if (fieldName === 'schema') {
            kind = FieldKind.SCHEMA_FIELD;
          } else if (typeDesc.kind === 'leaf') {
            switch (typeDesc.scalarKind) {
              case 'string':
                kind = FieldKind.SCALAR_STRING;
                break;
              case 'boolean':
                kind = FieldKind.SCALAR_BOOL;
                break;
              case 'int':
                kind = FieldKind.SCALAR_INT;
                break;
              case 'float':
                kind = FieldKind.SCALAR_FLOAT;
                break;
              default:
                kind = FieldKind.SCALAR_OTHER;
            }
          } else if (typeDesc.kind === 'object') {
            kind = FieldKind.OBJECT;
          } else if (typeDesc.kind === 'list') {
            kind = FieldKind.LIST;
          } else {
            kind = FieldKind.INTERFACE;
          }
        }

        fields.push({
          kind,
          responseKey,
          fieldName,
          isNonNull: typeDesc.isNonNull,
          isListReturn: typeDesc.kind === 'list',
          typeDesc,
          fieldDef,
          firstNode,
          hasArgs,
          staticArgs,
          childPlan,
          interfacePlans,
          interfaceType: target.kind === 'interface' ? target.type : undefined,
        });
      }

      return { fields, hasDefaultField };
    };

    const rootPlan = compileObjectPlan(queryType, [operation.selectionSet]);
    if (!rootPlan) {
      return null;
    }

    const resolveDefaultValue = (
      source: any,
      fieldName: string,
      isListReturn: boolean,
    ): any => {
      if (fieldName === 'schema') {
        return source.$schema;
      }
      const val = source[fieldName];
      if (val === undefined || val === null) {
        return null;
      }
      if (typeof val !== 'object') {
        return val;
      }
      if (Array.isArray(val)) {
        const len = val.length;
        if (len === 0) {
          return val;
        }
        for (let i = 0; i < len; i++) {
          const x = val[i];
          if (x !== null && !isRefFast(x)) {
            return val;
          }
        }
        const out: any[] = [];
        for (let i = 0; i < len; i++) {
          const x = val[i];
          const resolved =
            x === null ? null : resolveRefFast(bundle, refCache, x.$ref);
          if (isListReturn && Array.isArray(resolved)) {
            for (let j = 0; j < resolved.length; j++) {
              out.push(resolved[j]);
            }
          } else {
            out.push(resolved);
          }
        }
        return out;
      }
      if (isRefFast(val)) {
        return resolveRefFast(bundle, refCache, val.$ref);
      }
      return val;
    };

    const completeLeaf = (
      val: any,
      td: Extract<TypeDesc, { kind: 'leaf' }>,
    ) => {
      if (val === null || val === undefined) {
        if (td.isNonNull) throw FALLBACK;
        return null;
      }
      switch (td.scalarKind) {
        case 'string':
          if (typeof val === 'string') return val;
          if (typeof val === 'number' || typeof val === 'boolean') {
            return String(val);
          }
          throw FALLBACK;
        case 'boolean':
          if (typeof val === 'boolean') return val;
          throw FALLBACK;
        case 'int':
          if (typeof val === 'number' && Number.isInteger(val)) return val;
          throw FALLBACK;
        case 'float':
          if (typeof val === 'number' && Number.isFinite(val)) return val;
          throw FALLBACK;
        default:
          return td.type.serialize(val);
      }
    };

    const completeValue = (
      val: any,
      f: CompiledField,
      td: TypeDesc,
      schemaSet: Set<string>,
      varValues: Record<string, any>,
    ): any => {
      if (val === null || val === undefined) {
        if (td.isNonNull) throw FALLBACK;
        return null;
      }
      if (td.kind === 'leaf') {
        return completeLeaf(val, td);
      }
      if (td.kind === 'list') {
        if (!Array.isArray(val)) throw FALLBACK;
        const inner = td.inner;
        const len = val.length;
        if (inner.kind === 'interface') {
          const out: any[] = [];
          for (let i = 0; i < len; i++) {
            const item = val[i];
            if (item === null || item === undefined) {
              if (inner.isNonNull) throw FALLBACK;
              out.push(null);
              continue;
            }
            const concreteName = f.interfaceType!.resolveType!(
              item,
              undefined as any,
              undefined as any,
              f.interfaceType!,
            ) as string;
            const plan = f.interfacePlans!.get(concreteName);
            if (!plan) throw FALLBACK;
            // Skip empty `{}` objects from unmatched inline fragments directly
            if (plan.fields.length === 0) continue;
            out.push(executeObject(item, plan, schemaSet, varValues));
          }
          return out;
        }
        const out = new Array(len);
        if (inner.kind === 'object') {
          const plan = f.childPlan!;
          for (let i = 0; i < len; i++) {
            const item = val[i];
            if (item === null || item === undefined) {
              if (inner.isNonNull) throw FALLBACK;
              out[i] = null;
            } else {
              out[i] = executeObject(item, plan, schemaSet, varValues);
            }
          }
          return out;
        }
        if (inner.kind === 'leaf') {
          if (inner.scalarKind === 'string') {
            for (let i = 0; i < len; i++) {
              const item = val[i];
              if (typeof item === 'string') {
                out[i] = item;
              } else if (item === null || item === undefined) {
                if (inner.isNonNull) throw FALLBACK;
                out[i] = null;
              } else if (
                typeof item === 'number' ||
                typeof item === 'boolean'
              ) {
                out[i] = String(item);
              } else {
                throw FALLBACK;
              }
            }
            return out;
          }
          for (let i = 0; i < len; i++) {
            out[i] = completeLeaf(val[i], inner);
          }
          return out;
        }
        for (let i = 0; i < len; i++) {
          out[i] = completeValue(val[i], f, inner, schemaSet, varValues);
        }
        return out;
      }
      if (td.kind === 'object') {
        return executeObject(val, f.childPlan!, schemaSet, varValues);
      }
      if (td.kind === 'interface') {
        const concreteName = f.interfaceType!.resolveType!(
          val,
          undefined as any,
          undefined as any,
          f.interfaceType!,
        ) as string;
        const plan = f.interfacePlans!.get(concreteName);
        if (!plan) throw FALLBACK;
        return executeObject(val, plan, schemaSet, varValues);
      }
      throw FALLBACK;
    };

    const completeScalarSlow = (val: any, f: CompiledField): any => {
      if (val === undefined || val === null) {
        if (f.isNonNull) throw FALLBACK;
        return null;
      }
      if (typeof val === 'object' && isRefFast(val)) {
        val = resolveRefFast(bundle, refCache, val.$ref);
      }
      return completeLeaf(
        val,
        f.typeDesc as Extract<TypeDesc, { kind: 'leaf' }>,
      );
    };

    const executeObject = (
      source: any,
      plan: ObjectPlan,
      schemaSet: Set<string>,
      varValues: Record<string, any>,
    ): Record<string, any> => {
      if (plan.hasDefaultField && source.$schema) {
        schemaSet.add(source.$schema);
      }
      const fields = plan.fields;
      const len = fields.length;
      const result: Record<string, any> = {};

      for (let i = 0; i < len; i++) {
        const f = fields[i];
        switch (f.kind) {
          case FieldKind.SCALAR_STRING: {
            const val = source[f.fieldName];
            result[f.responseKey] =
              typeof val === 'string' ? val : completeScalarSlow(val, f);
            break;
          }
          case FieldKind.SCALAR_BOOL: {
            const val = source[f.fieldName];
            result[f.responseKey] =
              typeof val === 'boolean' ? val : completeScalarSlow(val, f);
            break;
          }
          case FieldKind.SCALAR_INT: {
            const val = source[f.fieldName];
            result[f.responseKey] =
              typeof val === 'number' && Number.isInteger(val)
                ? val
                : completeScalarSlow(val, f);
            break;
          }
          case FieldKind.SCALAR_FLOAT: {
            const val = source[f.fieldName];
            result[f.responseKey] =
              typeof val === 'number' && Number.isFinite(val)
                ? val
                : completeScalarSlow(val, f);
            break;
          }
          case FieldKind.SCALAR_OTHER: {
            let val = source[f.fieldName];
            if (val === undefined || val === null) {
              if (f.isNonNull) throw FALLBACK;
              result[f.responseKey] = null;
              break;
            }
            if (typeof val === 'object' && isRefFast(val)) {
              val = resolveRefFast(bundle, refCache, val.$ref);
              if (val === null || val === undefined) {
                if (f.isNonNull) throw FALLBACK;
                result[f.responseKey] = null;
                break;
              }
            }
            const leafTd = f.typeDesc as Extract<TypeDesc, { kind: 'leaf' }>;
            if (leafTd.type.name === 'JSON' && typeof val === 'object') {
              let serialized = jsonScalarCache.get(val);
              if (serialized === undefined) {
                serialized = JSON.stringify(val);
                jsonScalarCache.set(val, serialized);
              }
              result[f.responseKey] = serialized;
            } else {
              result[f.responseKey] = leafTd.type.serialize(val);
            }
            break;
          }
          case FieldKind.SCHEMA_FIELD: {
            const val = source.$schema;
            if (val === undefined || val === null) {
              if (f.isNonNull) throw FALLBACK;
              result[f.responseKey] = null;
            } else {
              result[f.responseKey] = String(val);
            }
            break;
          }
          case FieldKind.OBJECT: {
            let val = source[f.fieldName];
            if (val === undefined || val === null) {
              if (f.isNonNull) throw FALLBACK;
              result[f.responseKey] = null;
              break;
            }
            if (isRefFast(val)) {
              val = resolveRefFast(bundle, refCache, val.$ref);
              if (val === null || val === undefined) {
                if (f.isNonNull) throw FALLBACK;
                result[f.responseKey] = null;
                break;
              }
            }
            result[f.responseKey] = executeObject(
              val,
              f.childPlan!,
              schemaSet,
              varValues,
            );
            break;
          }
          case FieldKind.LIST: {
            const raw = source[f.fieldName];
            if (raw === undefined || raw === null) {
              if (f.isNonNull) throw FALLBACK;
              result[f.responseKey] = null;
              break;
            }
            if (!Array.isArray(raw)) {
              const resolved = isRefFast(raw)
                ? resolveRefFast(bundle, refCache, raw.$ref)
                : raw;
              result[f.responseKey] = completeValue(
                resolved,
                f,
                f.typeDesc,
                schemaSet,
                varValues,
              );
              break;
            }
            const val =
              raw.length === 0
                ? raw
                : resolveDefaultValue(source, f.fieldName, true);
            result[f.responseKey] = completeValue(
              val,
              f,
              f.typeDesc,
              schemaSet,
              varValues,
            );
            break;
          }
          case FieldKind.INTERFACE: {
            const val = resolveDefaultValue(source, f.fieldName, false);
            result[f.responseKey] = completeValue(
              val,
              f,
              f.typeDesc,
              schemaSet,
              varValues,
            );
            break;
          }
          case FieldKind.CUSTOM: {
            const args = f.hasArgs
              ? (f.staticArgs ??
                getArgumentValues(f.fieldDef!, f.firstNode!, varValues))
              : {};
            const val = f.fieldDef!.resolve!(source, args, { schemas: [] }, {
              fieldName: f.fieldName,
              returnType: f.fieldDef!.type,
            } as any);
            if (
              val !== null &&
              typeof val === 'object' &&
              typeof (val as { then?: unknown }).then === 'function'
            ) {
              throw FALLBACK;
            }
            result[f.responseKey] = completeValue(
              val,
              f,
              f.typeDesc,
              schemaSet,
              varValues,
            );
            break;
          }
          case FieldKind.TYPENAME: {
            result[f.responseKey] = f.typeName;
            break;
          }
        }
      }
      return result;
    };

    const varDefs = operation.variableDefinitions ?? [];

    return (
      variableValues: Record<string, any> | undefined,
    ): CompiledExecutionResult => {
      const coerced = getVariableValues(schema, varDefs, variableValues ?? {});
      if (coerced.errors) {
        throw FALLBACK;
      }
      const schemaSet = new Set<string>();
      const data = executeObject({}, rootPlan, schemaSet, coerced.coerced);
      return { data, schemas: Array.from(schemaSet) };
    };
  };

  return (
    document: DocumentNode,
    operation: OperationDefinitionNode,
    variableValues: Record<string, any> | undefined,
  ): CompiledExecutionResult | null => {
    const opKey = operation.name?.value ?? '';
    let docMap = compiledCache.get(document);
    if (docMap === undefined) {
      docMap = new Map();
      compiledCache.set(document, docMap);
    }
    let compiled = docMap.get(opKey);
    if (compiled === undefined) {
      compiled = compileOperation(document, operation);
      docMap.set(opKey, compiled);
    }
    if (compiled === null) {
      return null;
    }
    try {
      return compiled(variableValues);
    } catch (err) {
      if (err === FALLBACK) {
        return null;
      }
      // On any unexpected runtime error (e.g. BAD_FILTER_FIELD GraphQLError),
      // fall back to graphql-js for identical error formatting and status codes.
      return null;
    }
  };
};
