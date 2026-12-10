import express = require('express');

import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLError,
} from 'graphql';

import * as db from './db';
import { Datafile } from './types';

const isRef = (obj: unknown): boolean => {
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

// object types helpers
const addObjectType = (
  app: express.Express,
  bundleSha: string,
  name: string,
  obj: any,
) => {
  if (typeof app.get('objectTypes')[bundleSha] === 'undefined') {
    app.get('objectTypes')[bundleSha] = {};
  }
  app.get('objectTypes')[bundleSha][name] = obj;
};

const getObjectType = (app: express.Express, bundleSha: string, name: string) =>
  app.get('objectTypes')[bundleSha][name];

const getInterfaceType = (
  app: express.Express,
  bundleSha: string,
  name: string,
) => app.get('objectInterfaces')[bundleSha][name];

const getGqlType = (app: express.Express, bundleSha: string, name: string) => {
  const confsByName: Map<string, any> | undefined =
    app.get('gqlTypeConfs')?.[bundleSha];
  if (confsByName !== undefined) {
    return confsByName.get(name);
  }
  return app
    .get('bundles')
    [bundleSha].schema.confs.find((t: any) => t.name === name);
};

const jsonType = new GraphQLScalarType({
  name: 'JSON',
  serialize: JSON.stringify,
});

type FilterPredicate = (source: any) => boolean;

type FilterPredicateBuilder = (value: any) => FilterPredicate;

class Filter {
  constructor(
    public predicateBuilder: FilterPredicateBuilder,
    public gqlType: any,
  ) {
    this.predicateBuilder = predicateBuilder;
    this.gqlType = gqlType;
  }
}

interface FilterDict {
  [key: string]: Filter;
}

const falsePredicate = (_: any): boolean => false;

const truePredicate = (_: any): boolean => true;

const fieldEqPredicate = (field: string, value: any, source: any): boolean =>
  (source[field] ?? null) === value;

const fieldNotEqualPredicate = (
  field: string,
  value: any,
  source: any,
): boolean => {
  const sourceValue = source[field] ?? null;
  return value !== sourceValue;
};

const arrayEqPredicate = (
  field: string,
  comparisonArray: any,
  source: any,
): boolean => {
  const sourceArray = source[field] ?? null;
  if (sourceArray === comparisonArray) {
    return true;
  }
  return (
    sourceArray != null &&
    comparisonArray != null &&
    sourceArray.length === comparisonArray.length &&
    sourceArray.every(
      (val: any, index: number) => val === comparisonArray[index],
    )
  );
};

const fieldEqPredicateIgnoreNullBuilder =
  (field: string): FilterPredicateBuilder =>
  (value: any): FilterPredicate =>
    value === null ? truePredicate : fieldEqPredicate.bind(null, field, value);

const containsPredicate = (
  field: string,
  value: Set<string>,
  source: any,
): boolean => field in source && value.has(source[field]);

const isNonEmptyArray = (obj: any) => Array.isArray(obj) && obj.length > 0;

const resolveValue = (
  bundle: db.Bundle,
  root: any,
  context: any,
  info: any,
): any => {
  if (root == null) {
    return null;
  }
  // add root.$schema to the schemas extensions
  if (root.$schema) {
    if (context.schemaSet !== undefined) {
      context.schemaSet.add(root.$schema);
    } else if ('schemas' in context) {
      if (!context.schemas.includes(root.$schema)) {
        context.schemas.push(root.$schema);
      }
    } else {
      context.schemas = [root.$schema];
    }
  }

  if (info.fieldName === 'schema') return root.$schema;

  const val = root[info.fieldName];

  // if the item is undefined, return null
  if (typeof val === 'undefined') {
    return null;
  }

  if (val === null || typeof val !== 'object') {
    return val;
  }

  if (isNonEmptyArray(val)) {
    // if there are elements that aren't references (or null) return the
    // array as is
    for (let i = 0; i < val.length; i++) {
      const x = val[i];
      if (x !== null && !isRef(x)) {
        return val;
      }
    }

    // resolve all the reference elements of the array, keeping nulls
    let arrayResolve = val.map((x: db.Referencing | null) =>
      x === null ? null : db.resolveRef(bundle, x),
    );

    // `info.returnType` has information about what the GraphQL schema expects
    // as a return type. If it starts with `[` it means that we need to return
    // an array.
    if (String(info.returnType)[0] === '[') {
      arrayResolve = arrayResolve.flat(1);
    }

    return arrayResolve;
  }

  if (isRef(val)) return db.resolveRef(bundle, val);
  return val;
};

const getFilters = (
  app: express.Express,
  bundleSha: string,
  name: string,
): FilterDict => app.get('searchableFields')[bundleSha][name];

const SUPPORTED_FILTER_OPERATORS = ['in', 'filter', 'ne'];

const isConditionsObject = (conditionsObject: any): boolean => {
  if (conditionsObject == null) {
    return false;
  }
  return SUPPORTED_FILTER_OPERATORS.some((operator) =>
    Object.prototype.hasOwnProperty.call(conditionsObject, operator),
  );
};

const buildConditionsObjectPredicate = (
  field: string,
  value: any,
  fieldGqlType: any,
  app: express.Express,
  bundleSha: string,
): FilterPredicate => {
  let singlePredicate: FilterPredicate;
  if (Object.prototype.hasOwnProperty.call(value, 'in')) {
    const allowedValues = new Set(value.in as Array<string>);
    singlePredicate = (source: any) =>
      containsPredicate(field, allowedValues, source);
  } else if (Object.prototype.hasOwnProperty.call(value, 'filter')) {
    if (!fieldGqlType) {
      throw new GraphQLError(
        `Field "${field}" does not support nested filtering`,
        {
          extensions: {
            code: 'BAD_FILTER_FIELD',
          },
        },
      );
    }
    const filterSpecs = getFilters(app, bundleSha, fieldGqlType.name);
    const nestedPredicate = filterSpecs.filter.predicateBuilder(value.filter);
    const bundle = app.get('bundles')[bundleSha];
    const fieldInfo = { fieldName: field };
    singlePredicate = (source: any) => {
      const fieldValue = resolveValue(bundle, source, {}, fieldInfo);
      if (fieldValue == null) return false;
      return nestedPredicate(fieldValue);
    };
  } else if (Object.prototype.hasOwnProperty.call(value, 'ne')) {
    const neValue = value.ne;
    singlePredicate = (source: any) =>
      fieldNotEqualPredicate(field, neValue, source);
  } else {
    throw new GraphQLError(`Condition object ${value} unsupported`);
  }

  return (source: any): boolean => {
    if (Array.isArray(source)) {
      return source.every(singlePredicate);
    }
    return singlePredicate(source);
  };
};

const getGraphGQLTypeFields = (
  app: express.Express,
  bundleSha: string,
  gqlTypeName: any,
): any => {
  const gqlType = getGqlType(app, bundleSha, gqlTypeName);
  let fieldsMap = new Map<string, any>(
    gqlType.fields.map((f: any) => [f.name, f]),
  );

  if (gqlType.isInterface && gqlType.interfaceResolve.strategy === 'fieldMap') {
    Object.values(gqlType.interfaceResolve.fieldMap).forEach(
      (typeName: string) => {
        const interfaceFields = getGraphGQLTypeFields(app, bundleSha, typeName);
        fieldsMap = new Map([...fieldsMap, ...interfaceFields]);
      },
    );
  }
  return fieldsMap;
};

const filterObjectPredicateBuilder =
  (
    gqlType: any,
    app: express.Express,
    bundleSha: string,
  ): FilterPredicateBuilder =>
  (filterObject: any): FilterPredicate => {
    const supportedFieldsInSchema = getGraphGQLTypeFields(
      app,
      bundleSha,
      gqlType.name,
    );
    if (typeof filterObject !== 'object') return falsePredicate;
    const filters: FilterPredicate[] = Object.entries(filterObject).map(
      ([field, value]) => {
        const fieldType = supportedFieldsInSchema.get(field);
        if (fieldType == null) {
          throw new GraphQLError(
            `Field "${field}" does not exist on type "${gqlType.name}"`,
            {
              extensions: {
                code: 'BAD_FILTER_FIELD',
                gqlType: gqlType.name,
              },
            },
          );
        }
        const fieldGglType = getGqlType(app, bundleSha, fieldType.type);
        switch (true) {
          case fieldType.isList && Array.isArray(value):
            return arrayEqPredicate.bind(null, field, value);
          case isConditionsObject(value):
            return buildConditionsObjectPredicate(
              field,
              value,
              fieldGglType,
              app,
              bundleSha,
            );
          default:
            return fieldEqPredicate.bind(null, field, value);
        }
      },
    );
    return (source: any): boolean => filters.every((f) => f(source));
  };

const registerFilterArgs = (
  app: express.Express,
  bundleSha: string,
  gqlType: any,
  fields: string[],
) => {
  if (typeof app.get('searchableFields')[bundleSha] === 'undefined') {
    app.get('searchableFields')[bundleSha] = {};
  }

  const filters: FilterDict = {};

  // searchable fields + path
  [...fields, 'path'].forEach((field) => {
    filters[field] = new Filter(
      fieldEqPredicateIgnoreNullBuilder(field),
      GraphQLString,
    );
  });

  // generic filter object
  filters.filter = new Filter(
    filterObjectPredicateBuilder(gqlType, app, bundleSha),
    jsonType,
  );

  app.get('searchableFields')[bundleSha][gqlType.name] = filters;
};

// interface types helpers
const addInterfaceType = (
  app: express.Express,
  bundleSha: string,
  name: string,
  obj: any,
) => {
  if (typeof app.get('objectInterfaces')[bundleSha] === 'undefined') {
    app.get('objectInterfaces')[bundleSha] = {};
  }
  app.get('objectInterfaces')[bundleSha][name] = obj;
};

// datafile types to GraphQL type
const addDatafileSchema = (
  app: express.Express,
  bundleSha: string,
  datafileSchema: string,
  graphqlType: string,
) => {
  if (typeof app.get('datafileSchemas')[bundleSha] === 'undefined') {
    app.get('datafileSchemas')[bundleSha] = {};
  }
  app.get('datafileSchemas')[bundleSha][datafileSchema] = graphqlType;
};

const getGraphqlTypeForDatafileSchema = (
  app: express.Express,
  bundleSha: string,
  datafileSchema: string,
) => app.get('datafileSchemas')[bundleSha][datafileSchema];

// synthetic field resolver
const resolveSyntheticField = (
  bundle: db.Bundle,
  path: string,
  schema: string,
  subAttr: string,
): Datafile[] =>
  bundle.syntheticBackRefTrie.getDatafiles(schema, subAttr.split('.'), path);

const resolveDatafileSchemaField = (
  bundle: db.Bundle,
  schema: string,
  searchableFields: FilterDict,
  args: any,
): Datafile[] => {
  // that get is not guaranteed to return a value so if it doesn't, we will just return
  // undefined from the function rather than cause an error
  const datafiles = bundle.datafilesBySchema.get(schema);

  if (!datafiles) return [];

  const filterArgs = Object.entries(args).filter(([_, value]) => value != null);
  if (filterArgs.length === 0) {
    return datafiles;
  }

  const predicates = filterArgs.map(([key, value]) =>
    searchableFields[key].predicateBuilder(value),
  );
  return datafiles.filter((df: Datafile) =>
    predicates.every((predicate) => predicate(df)),
  );
};

const getInnerGqlType = (gqlType: any): any => {
  if ('ofType' in gqlType) {
    return getInnerGqlType(gqlType.ofType);
  }
  return gqlType;
};

// default resolver
export const defaultResolver = (app: express.Express, bundleSha: string) => {
  const bundle: db.Bundle = app.get('bundles')[bundleSha];
  return (root: any, args: any, context: any, info: any) => {
    const resolved = resolveValue(bundle, root, context, info);
    let hasArgs = false;
    for (const key in args) {
      if (Object.prototype.hasOwnProperty.call(args, key)) {
        hasArgs = true;
        break;
      }
    }
    if (hasArgs) {
      const filterSpecs = getFilters(
        app,
        bundleSha,
        getInnerGqlType(info.returnType),
      );
      const filterArgs = Object.entries(args).filter(
        ([_, value]) => value != null,
      );

      const predicates = filterArgs.map(([key, value]) =>
        filterSpecs[key].predicateBuilder(value),
      );
      if (Array.isArray(resolved)) {
        return resolved.filter((e) =>
          predicates.every((predicate) => predicate(e)),
        );
      }
      return !predicates.every((predicate) => predicate(resolved));
    }
    return resolved;
  };
};

// ------------------ START SCHEMA ------------------

const createSchemaType = (
  app: express.Express,
  bundleSha: string,
  conf: any,
) => {
  const objTypeConf: any = {};

  // name
  objTypeConf.name = conf.name;

  const bundle = app.get('bundles')[bundleSha];
  const sharedDefaultResolver = defaultResolver(app, bundleSha);

  // fields
  objTypeConf.fields = () =>
    conf.fields.reduce((objFields: any, fieldInfo: any) => {
      const fieldDef: any = {};

      // type
      let t: any = fieldInfo.type;

      if (typeof t === 'string') {
        switch (t) {
          case 'string':
            t = GraphQLString;
            break;
          case 'float':
            t = GraphQLFloat;
            break;
          case 'boolean':
            t = GraphQLBoolean;
            break;
          case 'int':
            t = GraphQLInt;
            break;
          case 'json':
            t = jsonType;
            break;
          default:
            if (fieldInfo.isInterface) {
              t = getInterfaceType(app, bundleSha, t);
            } else {
              t = getObjectType(app, bundleSha, t);
            }
        }
      }

      if (typeof t === 'undefined') {
        throw new Error(
          `fieldInfo type is undefined: ${JSON.stringify(fieldInfo)}`,
        );
      }

      if (fieldInfo.isList) {
        // make list elements non nullable
        t = new GraphQLList(new GraphQLNonNull(t));
      }

      if (fieldInfo.isRequired) {
        t = new GraphQLNonNull(t);
      }

      fieldDef.type = t;

      if (fieldInfo.datafileSchema) {
        // schema

        // add searchable fields

        const filterSpecs = getFilters(app, bundleSha, fieldInfo.type);
        fieldDef.args = Object.fromEntries(
          Object.entries(filterSpecs).map(
            ([searchableField, searchableFieldInfo]) => [
              searchableField,
              {
                type: searchableFieldInfo.gqlType,
              },
            ],
          ),
        );

        fieldDef.resolve = (root: any, args: any) =>
          resolveDatafileSchemaField(
            bundle,
            fieldInfo.datafileSchema,
            filterSpecs,
            args,
          );
      } else if (fieldInfo.synthetic) {
        // synthetic
        fieldDef.resolve = (root: any) =>
          resolveSyntheticField(
            bundle,
            root.path,
            fieldInfo.synthetic.schema,
            fieldInfo.synthetic.subAttr,
          );
      } else if (fieldInfo.isResource) {
        if (fieldInfo.type === 'string' && fieldInfo.resolveResource) {
          // a resource reference
          fieldDef.type = getObjectType(app, bundleSha, 'Resource_v1');
          fieldDef.resolve = (root: any) => {
            if (root[fieldInfo.name] !== undefined) {
              return bundle.resourcefiles.get(root[fieldInfo.name]);
            }
            return null;
          };
        } else if (
          fieldInfo.type == getObjectType(app, bundleSha, 'Resource_v1')
        ) {
          // a resource
          fieldDef.args = {
            path: { type: GraphQLString },
            schema: { type: GraphQLString },
          };
          fieldDef.resolve = (root: any, args: any) => {
            if (args.path) {
              return [bundle.resourcefiles.get(args.path)];
            }

            let results = Array.from(bundle.resourcefiles.values());

            if (args.schema) {
              results = results.filter((r: any) => r.$schema === args.schema);
            }

            return results;
          };
        }
      }

      // fields without a custom resolver get the default resolver
      if (!fieldDef.resolve) {
        fieldDef.resolve = sharedDefaultResolver;
      }

      // return
      objFields[fieldInfo.name] = fieldDef;
      return objFields;
    }, {});

  // interface
  if (conf.interface || conf.datafile) {
    objTypeConf.interfaces = () => {
      const interfaceType = getInterfaceType(app, bundleSha, conf.interface);
      const interfaces = interfaceType !== undefined ? [interfaceType] : [];
      const datafileGraphqlTypeNames = [
        ...interfaces.map((i) => i.name),
        conf.name,
      ];
      // TODO: prebuild graphql type to datafile schema mapping to speedup check
      const isDatafile = Object.values(
        app.get('datafileSchemas')[bundleSha] || {},
      ).some((graphqlType) => datafileGraphqlTypeNames.includes(graphqlType));
      if (isDatafile) {
        const datafileObject = getInterfaceType(
          app,
          bundleSha,
          'DatafileObject_v1',
        );
        if (datafileObject !== undefined) {
          return [...interfaces, datafileObject];
        }
      }
      return interfaces;
    };
  }

  // generate resolveType for interfaces
  if (conf.isInterface) {
    let resolveType: any;

    switch (conf.interfaceResolve.strategy) {
      case 'fieldMap':
        resolveType = (source: any) => {
          const { field } = conf.interfaceResolve;
          const fieldValue = source[field];
          const { fieldMap } = conf.interfaceResolve;
          return fieldMap[fieldValue];
        };
        break;
      case 'schema':
        resolveType = (source: any) => {
          const schema = source.$schema;
          const targetGraphqlType = getGraphqlTypeForDatafileSchema(
            app,
            bundleSha,
            schema,
          );
          const interfaceType = getInterfaceType(
            app,
            bundleSha,
            targetGraphqlType,
          );
          if (interfaceType !== undefined) {
            return interfaceType.resolveType(source);
          }
          return targetGraphqlType;
        };
        break;
      default:
        throw new Error('strategy not implemented');
    }

    objTypeConf.resolveType = resolveType;
  }

  let objType: any;

  if (conf.isInterface) {
    objType = new GraphQLInterfaceType(objTypeConf);
    addInterfaceType(app, bundleSha, conf.name, objType);
  } else {
    objType = new GraphQLObjectType(objTypeConf);
    addObjectType(app, bundleSha, conf.name, objType);
  }

  if (conf.datafile != undefined) {
    addDatafileSchema(app, bundleSha, conf.datafile, conf.name);
  }

  return objType;
};

export const generateAppSchema = (
  app: express.Express,
  bundleSha: string,
): GraphQLSchema => {
  let schemaData = app.get('bundles')[bundleSha].schema;

  if (typeof schemaData.confs !== 'undefined') {
    schemaData = schemaData.confs;
  }

  if (typeof app.get('objectTypes') === 'undefined') {
    app.set('objectTypes', {});
  }

  if (typeof app.get('objectInterfaces') === 'undefined') {
    app.set('objectInterfaces', {});
  }

  if (typeof app.get('datafileSchemas') === 'undefined') {
    app.set('datafileSchemas', {});
  }

  if (typeof app.get('searchableFields') === 'undefined') {
    app.set('searchableFields', {});
  }

  if (typeof app.get('gqlTypeConfs') === 'undefined') {
    app.set('gqlTypeConfs', {});
  }
  const confsByName = new Map<string, any>();
  for (const t of schemaData) {
    confsByName.set(t.name, t);
  }
  app.get('gqlTypeConfs')[bundleSha] = confsByName;

  // populate searchable fields
  schemaData.map((gqlType: any) =>
    registerFilterArgs(
      app,
      bundleSha,
      gqlType,
      gqlType.fields.filter((f: any) => f.isSearchable).map((f: any) => f.name),
    ),
  );

  schemaData.map((t: any) => createSchemaType(app, bundleSha, t));

  return new GraphQLSchema({
    types: Object.values(app.get('objectTypes')[bundleSha]),
    query: getObjectType(app, bundleSha, 'Query'),
  });
};
