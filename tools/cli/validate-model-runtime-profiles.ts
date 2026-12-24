import { parseStaticModelRuntimeProfiles } from '../../packages/prompt/public/model-runtime-profile.ts';

// Launchers pass JSON through the environment, never interpolate it into shell code.
// Do not echo declarations or upstream details on validation failure.
try {
  const profiles = parseStaticModelRuntimeProfiles(process.env.JG_MODEL_RUNTIME_PROFILES_JSON);
  if (!profiles.length || profiles.some(profile => !profile.providerEndpointDigest))
    throw new Error('endpoint-bound-profile-required');
} catch {
  process.exitCode = 1;
}
