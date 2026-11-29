import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeHostPaths, assertRuntimeHistoryConfiguration } from '../scripts/local-deployment-paths.mjs';
test('launcher preserves existing default Host data and isolates all files under an explicit root', () => {
  assert.deepEqual(runtimeHostPaths('/app', 'general-01', {}), { DATABASE_PATH:'/app/data/general-01/agentloop.db', RUNTIME_CATALOGUE_FILE:'/app/data/general-01/catalogue.db', SKILL_PACKAGE_STORE_ROOT:'/app/data/general-01/skill-packages', RUNTIME_ARCHIVE_ROOT:'/app/data/runtime-archives' });
  for(const id of ['general-01','general-02']){
    const paths=runtimeHostPaths('/app',id,{RUNTIME_DATA_ROOT:'/tmp/isolated'});
    assert.equal(paths.RUNTIME_CATALOGUE_FILE,'/tmp/isolated/'+id+'/catalogue.db');
    assert(Object.values(paths).every(p=>p.startsWith('/tmp/isolated/')));
  }
  assert.equal(runtimeHostPaths('/app','general-01',{RUNTIME_DATA_ROOT:'/tmp/isolated',RUNTIME_ARCHIVE_ROOT:'/archive'}).RUNTIME_ARCHIVE_ROOT,'/archive');
});
test('Redis startup requires explicit history configuration without silently switching backend', () => {
  assert.throws(()=>assertRuntimeHistoryConfiguration({}),/RUNTIME_HISTORY_DATABASE_URL/);
  for(const url of ['broken','redis://user@db/history','mysql://db'])assert.throws(()=>assertRuntimeHistoryConfiguration({RUNTIME_HISTORY_DATABASE_URL:url}),/TiDB|PostgreSQL|mysql/);
  assert.doesNotThrow(()=>assertRuntimeHistoryConfiguration({RUNTIME_HISTORY_DATABASE_URL:'mysql://user@db:4000/history'}));
  assert.doesNotThrow(()=>assertRuntimeHistoryConfiguration({RUNTIME_HISTORY_DATABASE_URL:'postgresql://user@db:5432/history'}));
  assert.doesNotThrow(()=>assertRuntimeHistoryConfiguration({RUNTIME_SUMMARY_TIDB_URL:'tidb://user@db/history'}));
  assert.doesNotThrow(()=>assertRuntimeHistoryConfiguration({AGENTLOOP_RUNTIME_STATE_BACKEND:'sqlite'}));
});
