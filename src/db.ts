import * as fs from 'fs';
import { createHash } from 'crypto';

import {
  GetObjectCommand,
  S3Client,
  waitUntilObjectExists,
} from '@aws-sdk/client-s3';
import { logger } from './logger';
import {
  buildSyntheticBackRefTrie,
  SyntheticBackRefTrie,
} from './syntheticBackRefTrie';
import { Datafile, GraphQLSchemaType } from './types';

// cannot use `import` (old package with no associated types)
const jsonpointer = require('jsonpointer');

export type ResourcefileBackRef = {
  path: string;
  datafileSchema: string;
  type: string;
  jsonpath: string;
};

export type Resourcefile = {
  path: string;
  content: string;
  sha256sum: string;
  backrefs: ResourcefileBackRef[];
};

export type Bundle = {
  datafiles: Map<string, Datafile>;
  datafilesBySchema: Map<string, Array<Datafile>>;
  fileHash: string;
  gitCommit: string;
  gitCommitTimestamp: string;
  refCache: Map<string, any>;
  resourcefiles: Map<string, Resourcefile>;
  schema: GraphQLSchemaType | any[];
  syntheticBackRefTrie: SyntheticBackRefTrie;
};

export type Referencing = {
  $ref: string;
};

export const resolveRef = (bundle: Bundle, itemRef: Referencing): any => {
  const ref = itemRef.$ref;
  const cached = bundle.refCache?.get(ref);
  if (cached !== undefined) {
    return cached;
  }

  const dollarIdx = ref.indexOf('$');
  const path = dollarIdx === -1 ? ref : ref.slice(0, dollarIdx);

  const datafile = bundle.datafiles.get(path);
  if (typeof datafile === 'undefined') {
    logger.error('Error retrieving datafile: %s', path);
    return null;
  }

  let exprIdx = dollarIdx;
  const hashIdx = ref.indexOf('#');
  if (hashIdx !== -1 && (exprIdx === -1 || hashIdx < exprIdx)) {
    exprIdx = hashIdx;
  }

  if (exprIdx === -1) {
    bundle.refCache?.set(ref, datafile);
    return datafile;
  }

  const expr = ref.slice(exprIdx);
  const resolvedData = jsonpointer.get(datafile, expr);
  if (typeof resolvedData === 'undefined') {
    logger.error(
      'Error resolving ref: datafile: "%s", expr: "%s"',
      JSON.stringify(datafile),
      expr,
    );
    return null;
  }

  bundle.refCache?.set(ref, resolvedData);
  return resolvedData;
};

const validateObject = (
  path: string,
  data: Record<string, unknown>,
  requiredFields: string[],
): void => {
  if (typeof path !== 'string') {
    throw new Error('Expecting string for path');
  }
  if (data === null || typeof data !== 'object') {
    throw new Error('Expecting object for data');
  }

  let hasAnyKey = false;
  for (const key in data) {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      hasAnyKey = true;
      break;
    }
  }
  if (!hasAnyKey) {
    throw new Error('Expected keys in data');
  }

  for (let i = 0; i < requiredFields.length; i++) {
    const field = requiredFields[i];
    if (!Object.prototype.hasOwnProperty.call(data, field)) {
      throw new Error(`Expecting ${field} in data`);
    }
  }
};

const parseDatafiles = (
  jsonData: Record<string, Datafile>,
): Map<string, Datafile> => {
  const datafiles = new Map<string, Datafile>();
  for (const path in jsonData) {
    if (Object.prototype.hasOwnProperty.call(jsonData, path)) {
      const data = jsonData[path];
      validateObject(path, data, ['$schema']);
      data.path = path;
      datafiles.set(path, data);
    }
  }
  return datafiles;
};

const hashDatafile = (contents: string | Buffer) =>
  createHash('sha256').update(contents).digest('hex');

const parseResourcefiles = (
  jsonData: Record<string, Resourcefile>,
): Map<string, Resourcefile> => {
  const resourcefiles = new Map<string, Resourcefile>();
  for (const path in jsonData) {
    if (Object.prototype.hasOwnProperty.call(jsonData, path)) {
      const data = jsonData[path];
      validateObject(path, data, ['path', 'content', 'sha256sum']);
      data.path = path;
      resourcefiles.set(path, data);
    }
  }
  return resourcefiles;
};

const buildDatafilesBySchema = (
  datafiles: Map<string, Datafile>,
): Map<string, Array<Datafile>> => {
  const datafilesBySchema = new Map<string, Array<Datafile>>();
  datafiles.forEach((datafile) => {
    const schema = datafile.$schema;
    const group = datafilesBySchema.get(schema);
    if (group === undefined) {
      datafilesBySchema.set(schema, [datafile]);
    } else {
      group.push(datafile);
    }
  });
  return datafilesBySchema;
};

const parseBundle = (contents: string, rawBytes?: Buffer): Bundle => {
  const parsedContents = JSON.parse(contents);
  const datafiles = parseDatafiles(parsedContents.data);
  const datafilesBySchema = buildDatafilesBySchema(datafiles);
  const schema = parsedContents.graphql;
  const syntheticBackRefTrie = buildSyntheticBackRefTrie(
    datafilesBySchema,
    schema,
  );
  return {
    datafiles,
    datafilesBySchema,
    schema,
    syntheticBackRefTrie,
    refCache: new Map<string, any>(),
    fileHash: hashDatafile(rawBytes ?? contents),
    gitCommit: parsedContents.git_commit,
    gitCommitTimestamp: parsedContents.git_commit_timestamp,
    resourcefiles: parseResourcefiles(parsedContents.resources),
  } as Bundle;
};

const bundleFromS3 = async (
  accessKeyId: string,
  secretAccessKey: string,
  region: string,
  bucket: string,
  key: string,
) => {
  const client = new S3Client({
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    region,
  });
  try {
    await waitUntilObjectExists(
      {
        client,
        maxWaitTime: 200,
      },
      {
        Bucket: bucket,
        Key: key,
      },
    );
  } catch (error) {
    throw new Error(`key ${key} not found in s3 bucket ${bucket}`);
  }

  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });
  const response = await client.send(command);
  const contents = await response.Body.transformToString('utf-8');

  return parseBundle(contents);
};

const readBundle = async (path: string): Promise<Bundle> => {
  const rawBytes = await fs.promises.readFile(path);
  return parseBundle(rawBytes.toString('utf-8'), rawBytes);
};

const isRetryableBundleError = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException)?.code === 'ENOENT' ||
  error instanceof SyntaxError;

const waitForBundle = async (
  path: string,
  timeoutSeconds: number,
  deadline = Date.now() + timeoutSeconds * 1000,
): Promise<Bundle> => {
  try {
    return await readBundle(path);
  } catch (error) {
    if (!isRetryableBundleError(error)) {
      throw error;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutSeconds}s waiting for ${path} to be a readable bundle: ${
          (error as Error).message
        }`,
      );
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return waitForBundle(path, timeoutSeconds, deadline);
};

const DEFAULT_DATAFILES_FILE = '/bundle/bundle.json';
const DEFAULT_DATAFILES_WAIT_TIMEOUT_SECONDS = 1;

export const bundleFromDisk = async (path: string) => {
  const loadPath =
    typeof path === 'undefined'
      ? (process.env.DATAFILES_FILE ?? DEFAULT_DATAFILES_FILE)
      : path;
  const waitTimeoutSeconds = process.env.DATAFILES_WAIT_TIMEOUT_SECONDS
    ? Number(process.env.DATAFILES_WAIT_TIMEOUT_SECONDS)
    : DEFAULT_DATAFILES_WAIT_TIMEOUT_SECONDS;
  if (waitTimeoutSeconds > 0) {
    return waitForBundle(loadPath, waitTimeoutSeconds);
  }
  return readBundle(loadPath);
};

export const bundleFromEnvironment = async () => {
  switch (process.env.LOAD_METHOD) {
    case 'fs':
      return bundleFromDisk(process.env.DATAFILES_FILE);
    case 's3':
      return bundleFromS3(
        process.env.AWS_ACCESS_KEY_ID,
        process.env.AWS_SECRET_ACCESS_KEY,
        process.env.AWS_REGION,
        process.env.AWS_S3_BUCKET,
        process.env.AWS_S3_KEY,
      );
    default:
      return {
        datafiles: new Map<string, Datafile>(),
        refCache: new Map<string, any>(),
        resourcefiles: new Map<string, Resourcefile>(),
        schema: {},
        fileHash: '',
        gitCommit: '',
        gitCommitTimestamp: '',
      } as Bundle;
  }
};

export const getInitialBundles = () => {
  if (process.env.INIT_BUNDLES) {
    return process.env.INIT_BUNDLES.split(',').map((bundleUrl: any) => {
      const urlParts = bundleUrl.split('://');
      switch (urlParts[0]) {
        case 'fs':
          return bundleFromDisk(urlParts[1]);
        case 's3':
          return bundleFromS3(
            process.env.AWS_ACCESS_KEY_ID,
            process.env.AWS_SECRET_ACCESS_KEY,
            process.env.AWS_REGION,
            process.env.AWS_S3_BUCKET,
            urlParts[1],
          );
        default:
          throw new Error(`incorrect bundle ${bundleUrl} specified`);
      }
    });
  }
  return [bundleFromEnvironment()];
};
