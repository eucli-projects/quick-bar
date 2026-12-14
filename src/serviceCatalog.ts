export const TEXT_SELECTION_PROTOCOL = 'text-selection.actions'
export const SUPPORTED_TEXT_SELECTION_VERSIONS: readonly string[] = ['1.0.0']

export type DiscoveredServiceProvider = {
  appId: string
  name: string
  versions: string[]
  icon?: string
}

export type DiscoveredServiceError = {
  appId: string
  index?: number
  code: string
  message: string
}

export type ServiceVersionEntry = {
  version: string
  supported: boolean
}

export type ProviderCatalogEntry = {
  appId: string
  name: string
  icon?: string
  versionEntries: ServiceVersionEntry[]
  supportedVersions: string[]
}

export type ProviderCatalog = {
  providers: ProviderCatalogEntry[]
  diagnostics: DiscoveredServiceError[]
}

export function buildProviderCatalog(
  providers: readonly DiscoveredServiceProvider[],
  errors: readonly DiscoveredServiceError[],
): ProviderCatalog {
  const mappedProviders: ProviderCatalogEntry[] = providers.map(provider => {
    const versionEntries = provider.versions.map(version => ({
      version,
      supported: SUPPORTED_TEXT_SELECTION_VERSIONS.includes(version),
    }))
    return {
      appId: provider.appId,
      name: provider.name.trim() || provider.appId,
      ...(provider.icon ? { icon: provider.icon } : {}),
      versionEntries,
      supportedVersions: versionEntries.filter(v => v.supported).map(v => v.version),
    }
  })

  return {
    providers: mappedProviders,
    diagnostics: errors.map(error => ({ ...error })),
  }
}
