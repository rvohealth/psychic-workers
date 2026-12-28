import PsychicAppWorkers from '../../src/psychic-app-workers/index.js'

/**
 * registers the given classes in the psychic app's service registry, the way
 * psychic's service loader would, runs the block, then restores whatever was
 * registered under those names before
 */
export default async function withRegisteredServices(
  registrations: Record<string, { setGlobalName(globalName: string): void }>,
  block: () => Promise<void>,
) {
  const services = PsychicAppWorkers.getOrFail().psychicApp.services
  const previous: Record<string, unknown> = {}
  for (const [globalName, serviceClass] of Object.entries(registrations)) {
    previous[globalName] = services[globalName]
    serviceClass.setGlobalName(globalName)
    services[globalName] = serviceClass
  }

  try {
    await block()
  } finally {
    for (const globalName of Object.keys(registrations)) {
      if (previous[globalName] === undefined) delete services[globalName]
      else services[globalName] = previous[globalName]
    }
  }
}
