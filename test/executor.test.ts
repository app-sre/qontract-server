import * as chai from 'chai';
import chaiHttp = require('chai-http');
import { graphql, parse, getOperationAST } from 'graphql';
import * as db from '../src/db';
import { createCompiledExecutor } from '../src/executor';
import { generateAppSchema } from '../src/schema';
import { appFromBundle, excludeEmptyObjectInArray } from '../src/server';

chai.use(chaiHttp);
const { expect } = chai;

describe('compiled GraphQL executor', () => {
  it('matches graphql-js output and extensions.schemas across query shapes', async () => {
    const bundle = await db.bundleFromDisk('test/server.data.json');
    const app = await appFromBundle([Promise.resolve(bundle)]);
    const schema = generateAppSchema(app, bundle.fileHash);
    const executeCompiled = createCompiledExecutor(schema, bundle);

    const queries = [
      `{ roles_v1 { name path schema permissions { __typename service ... on PermissionGithubOrgTeam_v1 { org } } } }`,
      `query Aliased { r: roles_v1(name: "role-A") { n: name } a: apps_v1 { title } }`,
      `query WithFragments { ...RoleFields } fragment RoleFields on Query { roles_v1 { ...RoleBody } } fragment RoleBody on Role_v1 { name permissions { ... on PermissionGithubOrgTeam_v1 { org } } }`,
      `query WithVars($name: String) { roles_v1(name: $name) { name } }`,
      `{ resources_v1(path: "/resource1.yml") { path content } }`,
    ];

    for (const source of queries) {
      const variables = source.includes('$name')
        ? { name: 'role-A' }
        : undefined;
      const ctx = { schemas: [] as string[] };
      const refResult = await graphql({
        schema,
        source,
        variableValues: variables,
        contextValue: ctx,
      });
      const expectedData = excludeEmptyObjectInArray(refResult.data);

      const doc = parse(source);
      const op = getOperationAST(doc);
      const compiledResult = executeCompiled(doc, op!, variables);

      expect(compiledResult).to.not.equal(null);
      expect(compiledResult!.data).to.deep.equal(expectedData);
      expect(new Set(compiledResult!.schemas)).to.deep.equal(
        new Set(ctx.schemas),
      );
    }
  });

  it('falls back to graphql-js for introspection, directives, and errors', async () => {
    const bundle = await db.bundleFromDisk('test/server.data.json');
    const app = await appFromBundle([Promise.resolve(bundle)]);
    const schema = generateAppSchema(app, bundle.fileHash);
    const executeCompiled = createCompiledExecutor(schema, bundle);

    const fallbackQueries = [
      `{ __schema { queryType { name } } }`,
      `query Conditional($show: Boolean!) { roles_v1 @include(if: $show) { name } }`,
    ];

    for (const source of fallbackQueries) {
      const doc = parse(source);
      const op = getOperationAST(doc);
      expect(executeCompiled(doc, op!, undefined)).to.equal(null);
    }

    // Verify introspection still succeeds end-to-end via Apollo fallback
    const resp = await chai
      .request(app)
      .post('/graphql')
      .send({ query: '{ __schema { queryType { name } } }' });
    expect(resp).to.have.status(200);
    expect(resp.body.data.__schema.queryType.name).to.equal('Query');
  });

  it('falls back to graphql-js on runtime resolver/filter errors with identical response', async () => {
    const bundle = await db.bundleFromDisk('test/filter/data.json');
    const app = await appFromBundle([Promise.resolve(bundle)]);

    const resp = await chai
      .request(app)
      .post('/graphql')
      .send({
        query:
          'query BadFilter($filter: JSON) { resources_v1(filter: $filter) { name } }',
        variables: { filter: { nonexistent_field: 'x' } },
      });
    expect(resp).to.have.status(200);
    expect(resp.body.errors).to.have.length(1);
    expect(resp.body.errors[0].extensions.code).to.equal('BAD_FILTER_FIELD');
  });
});
