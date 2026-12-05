// Names match the settings domains in a native Polaris v1 backup.
export const runtimeKeys = [
  'providers',
  'activeProviderId',
  'webdav',
  'search',
  'conversationSummaryModel',
  'memoryVectorRetrieval',
  'imageGeneration',
  'imageUnderstanding',
  'voiceGeneration',
  'toolPromptPreferences',
  'taskModeEnabled',
  'mcpServers',
  'mcpToolTimeoutSeconds',
  'companionHost',
  'companionConnections',
  'triggerRules',
] as const;
export const spaceKeys = [
  'appLanguage',
  'displayPreferences',
  'screenshotDebugOverlayEnabled',
  'theme',
  'customization',
  'collaboratorThemes',
  'activeWorld',
  'collectionShelf',
  'collectionProjectId',
  'activeCardId',
  'frontstageCollaboratorId',
  'editingCollaboratorId',
] as const;
export const collectionKeys = [
  'cards',
  'roomProjects',
  'projectFiles',
  'workspaceReferenceDocs',
  'imageCards',
  'deletedBundledCardIds',
] as const;
export const personaKeys = ['personas', 'activeCollaboratorId', 'seededDefaultPersonaIds'] as const;
export const roomKeys = ['groupConversations', 'roomDetails'] as const;
export const workspaceKeys = [
  'assetLibrary',
  ...roomKeys,
  ...runtimeKeys,
  ...spaceKeys,
  ...collectionKeys,
  ...personaKeys,
] as const;
export type WorkspaceKey = (typeof workspaceKeys)[number];
export type SettingsValues = Partial<Record<WorkspaceKey, unknown>>;
export type Versions = Partial<Record<WorkspaceKey, string>>;
export interface WorkspaceView {
  credentialsOnDevice?: boolean;
  epoch: string;
  revision: string;
  versions: Versions;
  values: SettingsValues;
  configured: Partial<Record<WorkspaceKey, string[]>>;
}
export interface SettingsChange {
  epoch: string;
  versions: Versions;
  values: SettingsValues;
  clear?: Partial<Record<WorkspaceKey, string[]>>;
}

export const credentialBindingFields = [
  'baseUrl',
  'url',
  'endpoint',
  'customEndpoint',
  'relayUrl',
  'path',
  'protocol',
  'providerId',
  'providerType',
  'provider',
  'username',
  'hostId',
  'clientId',
  'oauthClientId',
  'transport',
];

// Native space snapshots reference both backgrounds and user-installed fonts.
export function mapAppearanceAssets(
  value: unknown,
  map: (id: string) => string,
  assetField = false,
): unknown {
  if (typeof value === 'string') return assetField && value ? map(value) : value;
  if (Array.isArray(value)) return value.map((v) => mapAppearanceAssets(v, map, assetField));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        mapAppearanceAssets(
          v,
          map,
          assetField ||
            [
              'backgroundAssetId',
              'customFontAssetIds',
              'customFontScopeAssignments',
              'assetId',
              'previewAssetId',
              'assistantAvatarAssetId',
              'userAvatarAssetId',
            ].includes(k),
        ),
      ]),
    );
  return value;
}
