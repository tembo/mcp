import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCatalog, loadOpenApi } from '../src/openapi.js';
import { spec } from './spec.js';
import { normalizeOpenApi } from '../scripts/normalize-openapi.js';

it('ignores generated response timestamps while preserving request defaults and API changes', () => {
  const schema = (timestamp: string, description = 'Created') => ({
    openapi: '3.1.0',
    paths: { '/test': { post: {
      requestBody: { content: { 'application/json': { schema: { type: 'string', default: '2026-01-01T00:00:00.000Z' } } } },
      responses: { '200': { description, content: { 'application/json': { schema: { type: 'object', properties: {
        createdAt: { type: 'string', default: timestamp },
        name: { type: 'string', default: 'untitled', example: { default: '2026-01-01T00:00:00.000Z' } },
      } } } } } },
    } } },
  });
  const first = schema('2026-01-01T00:00:00.000Z');
  const normalized = normalizeOpenApi(first) as typeof first;
  assert.deepEqual(normalized, normalizeOpenApi(schema('2026-01-02T00:00:00.000Z')));
  assert.notDeepEqual(normalized, normalizeOpenApi(schema('2026-01-02T00:00:00.000Z', 'Changed')));
  assert.deepEqual(normalized.paths['/test'].post.requestBody, first.paths['/test'].post.requestBody);
  assert.equal(normalized.paths['/test'].post.responses['200'].content['application/json'].schema.properties.name.default, 'untitled');
  assert.deepEqual(normalized.paths['/test'].post.responses['200'].content['application/json'].schema.properties.name.example, first.paths['/test'].post.responses['200'].content['application/json'].schema.properties.name.example);
  assert.equal(first.paths['/test'].post.responses['200'].content['application/json'].schema.properties.createdAt.default, '2026-01-01T00:00:00.000Z');
});

it('loads the bundled catalog without a reachable API and generates stable names', async () => {
  const apiUrl = 'http://127.0.0.1:1';
  const content = await loadOpenApi({ apiUrl });
  const first = await createCatalog(content, apiUrl);
  const second = await createCatalog(content, apiUrl);
  assert.ok(first.entries.length > 0);
  assert.deepEqual([...first.byName.keys()], [...second.byName.keys()]);
});

it('validates skill sharing audiences and nullable Bot compaction limits from the bundled contract', async () => {
  const catalog = await createCatalog(await loadOpenApi({ apiUrl: 'http://127.0.0.1:1' }), 'http://127.0.0.1:1');
  const skill = catalog.byName.get('create-skill')!;
  const body = { name: 'Review', description: 'Review code', files: [{ filename: 'SKILL.md', content: 'Review code.' }] };
  assert.equal(skill.validate(body).valid, true);
  for (const share of [[{ type: 'user', id: 'member-one' }], [{ type: 'team', id: 'team-one' }], [{ type: 'organization' }]]) {
    assert.equal(skill.validate({ ...body, share }).valid, true);
  }
  for (const share of [[{ type: 'user' }], [{ type: 'team', id: 12 }], [{ type: 'organization', id: 'extra' }], Array(101).fill({ type: 'organization' })]) {
    assert.equal(skill.validate({ ...body, share }).valid, false);
  }
  for (const name of ['create-bot', 'update-bot']) {
    const bot = catalog.byName.get(name)!;
    const args = name === 'update-bot' ? { botId: '7c9e6679-7425-40de-944b-e07fc1f90ae7' } : { name: 'Review' };
    for (const compactAtTokens of [null, 100_000, 2_000_000]) assert.equal(bot.validate({ ...args, compactAtTokens }).valid, true);
    for (const compactAtTokens of [99_999, 2_000_001, 100_000.5, '100000']) assert.equal(bot.validate({ ...args, compactAtTokens }).valid, false);
  }
});

it('loads an explicit local snapshot and fails closed on missing or invalid files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tembo-schema-'));
  const config = { apiUrl: 'http://127.0.0.1:1', schemaPath: join(directory, 'schema.json') };
  try {
    await assert.rejects(loadOpenApi(config));
    await writeFile(config.schemaPath, JSON.stringify(spec));
    assert.deepEqual(JSON.parse(await loadOpenApi(config)), spec);
    for (const content of ['not json', '{}', '{"openapi":"3.1.0","paths":{}}']) {
      await writeFile(config.schemaPath, content);
      await assert.rejects(loadOpenApi(config));
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});

it('leaves out file upload and redirect-only download operations the JSON executor cannot serve', async () => {
  const ok = { '200': { description: 'OK', content: { 'application/json': { schema: { type: 'object' } } } } };
  const content = JSON.stringify({ openapi: '3.1.0', info: { title: 'Files', version: '1' }, paths: { '/v1/users/{userId}/profile-picture': {
    get: { operationId: 'retrieveUserProfilePicture', parameters: [{ in: 'path', name: 'userId', required: true, schema: { type: 'string' } }], responses: { '302': { description: 'Redirect' } } },
    put: { operationId: 'updateUserProfilePicture', parameters: [{ in: 'path', name: 'userId', required: true, schema: { type: 'string' } }],
      requestBody: { content: { 'multipart/form-data': { schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } } } }, responses: ok },
    delete: { operationId: 'deleteUserProfilePicture', parameters: [{ in: 'path', name: 'userId', required: true, schema: { type: 'string' } }], responses: ok },
  } } });
  const catalog = await createCatalog(content, 'https://api.example.com');
  assert.deepEqual(catalog.entries.map((entry) => entry.tool.name), ['delete-user-profile-picture']);
});
