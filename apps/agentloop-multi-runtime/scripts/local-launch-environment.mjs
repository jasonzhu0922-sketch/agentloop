import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

/** Resolve launcher settings before choosing ports, Hosts, paths or child defaults.
 * Explicit process values win; role-specific child filtering remains separate.
 */
export function loadLocalLaunchEnvironment(appRoot, environment = process.env) {
  const loadMissing = path => {
    if (!existsSync(path)) return;
    for (const [key, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
      if (environment[key] === undefined) environment[key] = value;
    }
  };
  loadMissing(resolve(appRoot, '.env'));
  if (environment.LLM_PROVIDER_ENV_FILE) loadMissing(resolve(appRoot, environment.LLM_PROVIDER_ENV_FILE));
  return environment;
}
