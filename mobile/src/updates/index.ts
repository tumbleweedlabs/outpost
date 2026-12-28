export {
  DEFAULT_DOGFOOD_OTA_RESUME_COOLDOWN_MS,
  createDogfoodOtaController,
  createExpoUpdatesAdapter,
  extractGitShaFromManifest,
  extractUpdateIdFromManifest,
  type CheckForUpdateOptions,
  type DogfoodOtaCheckOutcome,
  type DogfoodOtaController,
  type DogfoodOtaControllerOptions,
  type DogfoodOtaSnapshot,
  type DogfoodOtaStatus,
  type DogfoodOtaUpdatesAdapter,
} from './dogfood-ota-controller';
export { useDogfoodOtaSnapshot } from './use-dogfood-ota';
